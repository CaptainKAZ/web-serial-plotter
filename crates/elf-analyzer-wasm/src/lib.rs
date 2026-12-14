use cpp_demangle::{DemangleOptions, Symbol};
use gimli::{
    AttributeValue, DebugInfoOffset, Dwarf, DwarfSections, EndianSlice, Expression, Operation,
    RunTimeEndian, Unit,
};
use log::{debug, error, info, warn};
use object::{Object, ObjectSection, ObjectSymbol, SectionFlags, SymbolKind};
use serde::Serialize;
use wasm_bindgen::prelude::*;

const MAX_RECURSION_DEPTH: usize = 15;
const MAX_SIZE_CALC_DEPTH: usize = 10;
const MAX_ARRAY_EXPAND_ELEMENTS: u64 = 512;
const LARGE_ARRAY_PREVIEW_ELEMENTS: u64 = 32;

const SHF_WRITE: u64 = 0x1;
const SHF_ALLOC: u64 = 0x2;

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct BaseVariableInfo {
    pub name: String,
    pub type_name: String,
    pub address: u64,
    pub size: u64,
    pub file_name: Option<String>,
    pub line_number: Option<u64>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct RamRegion {
    pub name: String,
    pub address: u64,
    pub size: u64,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct ElfMetadata {
    pub architecture: String,
    pub is_little_endian: bool,
    pub entry_point: u64,
    pub has_dwarf: bool,
    pub rtt_symbol_address: Option<u64>,
    pub rtt_symbol_size: Option<u64>,
    pub ram_regions: Vec<RamRegion>,
}

#[wasm_bindgen(start)]
pub fn start() {
    static START: std::sync::Once = std::sync::Once::new();
    START.call_once(|| {
        console_error_panic_hook::set_once();
        wasm_logger::init(wasm_logger::Config::new(log::Level::Info));
        info!("ELF Analyzer Wasm v0.2 initialized.");
    });
}

fn load_section<'data>(
    obj_file: &'data object::File<'data>,
    id: gimli::SectionId,
) -> Result<EndianSlice<'data, RunTimeEndian>, gimli::Error> {
    let data = obj_file
        .section_by_name(id.name())
        .and_then(|section| section.data().ok())
        .unwrap_or(&[]);
    let endian = if obj_file.is_little_endian() {
        RunTimeEndian::Little
    } else {
        RunTimeEndian::Big
    };
    Ok(EndianSlice::new(data, endian))
}

fn get_type_size(
    dwarf: &Dwarf<EndianSlice<RunTimeEndian>>,
    unit: &Unit<EndianSlice<RunTimeEndian>, usize>,
    type_offset: DebugInfoOffset,
    depth: usize,
) -> Option<u64> {
    if depth > MAX_SIZE_CALC_DEPTH {
        return None;
    }

    let unit_offset = type_offset.to_unit_offset(&unit.header)?;
    let die = unit.entry(unit_offset).ok()?;

    if let Some(size) = die
        .attr_value(gimli::DW_AT_byte_size)
        .ok()
        .flatten()
        .and_then(|a| a.udata_value())
    {
        if size > 0 {
            return Some(size);
        }
    }

    match die.tag() {
        gimli::DW_TAG_pointer_type | gimli::DW_TAG_reference_type => {
            Some(unit.header.address_size() as u64)
        }
        gimli::DW_TAG_typedef
        | gimli::DW_TAG_const_type
        | gimli::DW_TAG_volatile_type
        | gimli::DW_TAG_restrict_type => {
            let underlying_type_attr = die.attr_value(gimli::DW_AT_type).ok().flatten()?;
            match underlying_type_attr {
                AttributeValue::UnitRef(offset) => {
                    let underlying_dio = offset.to_debug_info_offset(&unit.header)?;
                    get_type_size(dwarf, unit, underlying_dio, depth + 1)
                }
                _ => None,
            }
        }
        gimli::DW_TAG_enumeration_type => {
            if let Some(AttributeValue::UnitRef(enum_underlying_type_ref)) =
                die.attr_value(gimli::DW_AT_type).ok().flatten()
            {
                if let Some(enum_underlying_dio) =
                    enum_underlying_type_ref.to_debug_info_offset(&unit.header)
                {
                    return get_type_size(dwarf, unit, enum_underlying_dio, depth + 1);
                }
            }
            die.attr_value(gimli::DW_AT_byte_size)
                .ok()
                .flatten()
                .and_then(|a| a.udata_value())
        }
        _ => None,
    }
}

pub fn analyze_elf_variables_native(elf_bytes: &[u8]) -> Result<Vec<BaseVariableInfo>, String> {
    let mut results: Vec<BaseVariableInfo> = Vec::new();

    let obj_file =
        object::File::parse(elf_bytes).map_err(|e| format!("Failed to parse ELF file: {}", e))?;

    let has_debug_info = obj_file
        .section_by_name(".debug_info")
        .and_then(|s| s.data().ok())
        .map(|d| !d.is_empty())
        .unwrap_or(false);

    if has_debug_info {
        let sections = DwarfSections::load(|id| load_section(&obj_file, id))
            .map_err(|e| format!("Failed to load DWARF sections: {}", e))?;

        let dwarf = sections.borrow(|section| {
            gimli::EndianSlice::new(
                section,
                if obj_file.is_little_endian() {
                    RunTimeEndian::Little
                } else {
                    RunTimeEndian::Big
                },
            )
        });

        let mut iter = dwarf.units();
        while let Some(header) = iter.next().unwrap_or(None) {
            let unit = match dwarf.unit(header.clone()) {
                Ok(u) => u,
                Err(e) => {
                    warn!(
                        "Failed to parse DWARF unit at offset {:?}: {:?}",
                        header.offset(),
                        e
                    );
                    continue;
                }
            };

            let mut tree = match unit.entries_tree(None) {
                Ok(t) => t,
                Err(_) => continue,
            };
            let root_node = match tree.root() {
                Ok(r) => r,
                Err(_) => continue,
            };

            let mut cursor = root_node.children();
            while let Some(child_node) = cursor.next().unwrap_or(None) {
                process_die_node_for_variables(child_node, &dwarf, &unit, &mut results);
            }
        }
    }

    // Fallback to ELF symbol table when DWARF produces no variables (e.g. stripped / non-debug build)
    if results.is_empty() {
        for sym in obj_file.symbols() {
            if sym.kind() == SymbolKind::Data && !sym.is_undefined() && sym.size() > 0 {
                if let Ok(raw_name) = sym.name() {
                    if raw_name.is_empty() || raw_name.starts_with('$') {
                        continue;
                    }
                    let demangled = Symbol::new(raw_name.as_bytes())
                        .ok()
                        .and_then(|s| s.demangle(&DemangleOptions::default()).ok())
                        .unwrap_or_else(|| raw_name.to_string());
                    let size = sym.size();
                    let inferred_type = match size {
                        1 => "uint8_t",
                        2 => "uint16_t",
                        4 => "uint32_t",
                        8 => "uint64_t",
                        _ => "symbol_bytes",
                    };
                    results.push(BaseVariableInfo {
                        name: demangled,
                        type_name: inferred_type.to_string(),
                        address: sym.address(),
                        size,
                        file_name: None,
                        line_number: None,
                    });
                }
            }
        }
    }

    results.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.address.cmp(&b.address)));
    results.dedup_by(|a, b| a.name == b.name && a.address == b.address && a.size == b.size);
    Ok(results)
}

pub fn extract_elf_metadata_native(elf_bytes: &[u8]) -> Result<ElfMetadata, String> {
    let obj_file =
        object::File::parse(elf_bytes).map_err(|e| format!("Failed to parse ELF file: {}", e))?;

    let has_dwarf = obj_file
        .section_by_name(".debug_info")
        .and_then(|s| s.data().ok())
        .map(|d| !d.is_empty())
        .unwrap_or(false);

    let mut rtt_symbol_address: Option<u64> = None;
    let mut rtt_symbol_size: Option<u64> = None;

    for sym in obj_file.symbols() {
        if sym.is_undefined() {
            continue;
        }
        if let Ok(name) = sym.name() {
            if name == "_SEGGER_RTT" || name == "SEGGER_RTT" {
                rtt_symbol_address = Some(sym.address());
                rtt_symbol_size = if sym.size() > 0 {
                    Some(sym.size())
                } else {
                    None
                };
                if name == "_SEGGER_RTT" {
                    break;
                }
            }
        }
    }

    let mut raw_regions: Vec<RamRegion> = Vec::new();
    for section in obj_file.sections() {
        let size = section.size();
        let addr = section.address();
        if size == 0 {
            continue;
        }
        let is_writable_alloc = match section.flags() {
            SectionFlags::Elf { sh_flags } => {
                (sh_flags & SHF_ALLOC != 0) && (sh_flags & SHF_WRITE != 0)
            }
            _ => false,
        };
        if is_writable_alloc {
            let name = section.name().unwrap_or(".ram").to_string();
            raw_regions.push(RamRegion {
                name,
                address: addr,
                size,
            });
        }
    }

    raw_regions.sort_by_key(|r| r.address);

    // Merge contiguous or tightly adjacent writable sections (gap <= 64 bytes)
    let mut merged_regions: Vec<RamRegion> = Vec::new();
    for reg in raw_regions {
        if let Some(last) = merged_regions.last_mut() {
            let last_end = last.address.saturating_add(last.size);
            let reg_end = reg.address.saturating_add(reg.size);
            if reg.address <= last_end.saturating_add(64) {
                if reg_end > last_end {
                    last.size = reg_end - last.address;
                }
                if !last.name.contains(&reg.name) {
                    last.name = format!("{}+{}", last.name, reg.name);
                }
                continue;
            }
        }
        merged_regions.push(reg);
    }

    Ok(ElfMetadata {
        architecture: format!("{:?}", obj_file.architecture()),
        is_little_endian: obj_file.is_little_endian(),
        entry_point: obj_file.entry(),
        has_dwarf,
        rtt_symbol_address,
        rtt_symbol_size,
        ram_regions: merged_regions,
    })
}

#[wasm_bindgen]
pub fn analyze_elf_recursively(elf_bytes: &[u8]) -> Result<JsValue, JsValue> {
    info!(
        "Starting recursive ELF analysis ({} bytes).",
        elf_bytes.len()
    );
    match analyze_elf_variables_native(elf_bytes) {
        Ok(results) => {
            info!("ELF analysis complete. Found {} symbols.", results.len());
            serde_wasm_bindgen::to_value(&results)
                .map_err(|e| JsValue::from_str(&format!("Serialization error: {}", e)))
        }
        Err(e) => {
            error!("{}", e);
            Err(JsValue::from_str(&e))
        }
    }
}

#[wasm_bindgen]
pub fn analyze_elf_metadata(elf_bytes: &[u8]) -> Result<JsValue, JsValue> {
    match extract_elf_metadata_native(elf_bytes) {
        Ok(meta) => serde_wasm_bindgen::to_value(&meta)
            .map_err(|e| JsValue::from_str(&format!("Serialization error: {}", e))),
        Err(e) => {
            error!("{}", e);
            Err(JsValue::from_str(&e))
        }
    }
}

fn process_die_node_for_variables<'abbrev, 'unit, 'tree, 'data>(
    node: gimli::EntriesTreeNode<'abbrev, 'unit, 'tree, EndianSlice<'data, RunTimeEndian>>,
    dwarf: &Dwarf<EndianSlice<'data, RunTimeEndian>>,
    unit: &'unit Unit<EndianSlice<'data, RunTimeEndian>, usize>,
    results: &mut Vec<BaseVariableInfo>,
) {
    let die = node.entry();

    if die.tag() == gimli::DW_TAG_variable {
        let location_attr_opt = die.attr_value(gimli::DW_AT_location).ok().flatten();
        let declaration_flag = die
            .attr_value(gimli::DW_AT_declaration)
            .ok()
            .flatten()
            .map_or(false, |attr| matches!(attr, AttributeValue::Flag(true)));
        let specification_attr_opt = die.attr_value(gimli::DW_AT_specification).ok().flatten();

        if location_attr_opt.is_none() && specification_attr_opt.is_none() {
            if declaration_flag {
                // Pure declaration
            }
            let mut children_cursor = node.children();
            while let Some(child_node) = children_cursor.next().unwrap_or(None) {
                process_die_node_for_variables(child_node, dwarf, unit, results);
            }
            return;
        }

        let mut name_av_opt: Option<AttributeValue<EndianSlice<RunTimeEndian>, usize>> = None;
        let mut type_attr_opt: Option<AttributeValue<EndianSlice<RunTimeEndian>, usize>> = None;
        let mut decl_file_attr_opt: Option<AttributeValue<EndianSlice<RunTimeEndian>, usize>> =
            None;
        let mut decl_line_attr_opt: Option<AttributeValue<EndianSlice<RunTimeEndian>, usize>> =
            None;

        if let Some(AttributeValue::UnitRef(spec_offset)) = specification_attr_opt {
            if let Ok(spec_die) = unit.entry(spec_offset) {
                name_av_opt = spec_die
                    .attr_value(gimli::DW_AT_linkage_name)
                    .ok()
                    .flatten()
                    .or_else(|| {
                        spec_die
                            .attr_value(gimli::DW_AT_MIPS_linkage_name)
                            .ok()
                            .flatten()
                    })
                    .or_else(|| spec_die.attr_value(gimli::DW_AT_name).ok().flatten());
                type_attr_opt = spec_die.attr_value(gimli::DW_AT_type).ok().flatten();
                decl_file_attr_opt = spec_die.attr_value(gimli::DW_AT_decl_file).ok().flatten();
                decl_line_attr_opt = spec_die.attr_value(gimli::DW_AT_decl_line).ok().flatten();
            } else {
                warn!("Failed to lookup specification DIE at {:?}", spec_offset);
            }
        } else {
            name_av_opt = die
                .attr_value(gimli::DW_AT_linkage_name)
                .ok()
                .flatten()
                .or_else(|| {
                    die.attr_value(gimli::DW_AT_MIPS_linkage_name)
                        .ok()
                        .flatten()
                })
                .or_else(|| die.attr_value(gimli::DW_AT_name).ok().flatten());
            type_attr_opt = die.attr_value(gimli::DW_AT_type).ok().flatten();
            decl_file_attr_opt = die.attr_value(gimli::DW_AT_decl_file).ok().flatten();
            decl_line_attr_opt = die.attr_value(gimli::DW_AT_decl_line).ok().flatten();
        }

        if let (
            Some(name_attribute_value),
            Some(AttributeValue::UnitRef(type_unit_offset)),
            Some(loc_av_val),
        ) = (name_av_opt, type_attr_opt, location_attr_opt)
        {
            let raw_var_name = match dwarf.attr_string(unit, name_attribute_value) {
                Ok(name_slice) => name_slice.to_string_lossy().into_owned(),
                Err(_) => format!("<unnamed_var_offset_{:?}>", die.offset().0),
            };

            let var_name = match Symbol::new(raw_var_name.as_bytes()) {
                Ok(sym) => sym
                    .demangle(&DemangleOptions::default())
                    .unwrap_or_else(|_| raw_var_name.clone()),
                Err(_) => raw_var_name.clone(),
            };

            if raw_var_name != var_name {
                debug!("Demangled '{}' -> '{}'", raw_var_name, var_name);
            }

            let type_debug_info_offset = match type_unit_offset.to_debug_info_offset(&unit.header) {
                Some(dio) => dio,
                None => {
                    warn!(
                        "Variable '{}' has invalid type offset. Skipping.",
                        var_name
                    );
                    return;
                }
            };

            let mut file_name: Option<String> = None;
            let mut line_number: Option<u64> = None;

            if let Some(line_attr_val) = decl_line_attr_opt {
                line_number = line_attr_val.udata_value();
            }

            let file_index_opt: Option<u64> = match decl_file_attr_opt {
                Some(AttributeValue::FileIndex(val)) => Some(val),
                Some(AttributeValue::Udata(val)) => Some(val),
                Some(AttributeValue::Sdata(val)) => Some(val as u64),
                Some(AttributeValue::Data1(val)) => Some(val as u64),
                Some(AttributeValue::Data2(val)) => Some(val as u64),
                Some(AttributeValue::Data4(val)) => Some(val as u64),
                Some(AttributeValue::Data8(val)) => Some(val),
                _ => None,
            };

            if let Some(file_index) = file_index_opt {
                if let Some(line_program) = unit.line_program.as_ref() {
                    let lp_header = line_program.header();
                    if file_index > 0 && file_index as usize <= lp_header.file_names().len() {
                        if let Some(file_entry) = lp_header.file(file_index) {
                            let mut path_str = String::new();
                            let dir_index = file_entry.directory_index();
                            if dir_index != 0 {
                                if let Some(dir_av) = lp_header.directory(dir_index) {
                                    if let Ok(dir_s) = dwarf.attr_string(unit, dir_av.clone()) {
                                        let dir_part = dir_s.to_string_lossy();
                                        if !dir_part.is_empty() {
                                            path_str.push_str(&dir_part);
                                            if !dir_part.ends_with('/') {
                                                path_str.push('/');
                                            }
                                        }
                                    }
                                }
                            }
                            if let Ok(file_s) = dwarf.attr_string(unit, file_entry.path_name()) {
                                path_str.push_str(&file_s.to_string_lossy());
                            }
                            if !path_str.is_empty() {
                                file_name = Some(path_str);
                            }
                        }
                    }
                }
            }

            let mut var_address: Option<u64> = None;
            if let AttributeValue::Exprloc(expr) = loc_av_val {
                var_address = evaluate_simple_address_expr(expr, unit.encoding());
            }

            if let Some(address) = var_address {
                walk_type_die(
                    dwarf,
                    unit,
                    type_debug_info_offset,
                    var_name,
                    address,
                    results,
                    0,
                    file_name,
                    line_number,
                );
            }
        }
    }

    let mut children_cursor = node.children();
    while let Some(child_node) = children_cursor.next().unwrap_or(None) {
        process_die_node_for_variables(child_node, dwarf, unit, results);
    }
}

fn evaluate_simple_address_expr(
    expr: Expression<EndianSlice<RunTimeEndian>>,
    encoding: gimli::Encoding,
) -> Option<u64> {
    let mut ops_iter = expr.operations(encoding);
    match ops_iter.next() {
        Ok(Some(Operation::Address { address })) => {
            if ops_iter.next().unwrap_or(None).is_none() {
                return Some(address);
            }
        }
        _ => {}
    }
    None
}

fn evaluate_member_location_attr(
    attr: AttributeValue<EndianSlice<RunTimeEndian>, usize>,
    encoding: gimli::Encoding,
) -> Option<u64> {
    match attr {
        AttributeValue::Udata(offset) => Some(offset),
        AttributeValue::Sdata(offset) if offset >= 0 => Some(offset as u64),
        AttributeValue::Data1(v) => Some(v as u64),
        AttributeValue::Data2(v) => Some(v as u64),
        AttributeValue::Data4(v) => Some(v as u64),
        AttributeValue::Data8(v) => Some(v),
        AttributeValue::Exprloc(expr) => evaluate_member_offset_expr(expr, encoding),
        _ => None,
    }
}

fn evaluate_member_offset_expr(
    expr: Expression<EndianSlice<RunTimeEndian>>,
    encoding: gimli::Encoding,
) -> Option<u64> {
    let mut ops_iter = expr.operations(encoding);
    match ops_iter.next() {
        Ok(Some(Operation::PlusConstant { value })) => Some(value),
        Ok(Some(Operation::UnsignedConstant { value })) => Some(value),
        Ok(Some(Operation::SignedConstant { value })) if value >= 0 => Some(value as u64),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn walk_type_die<'data>(
    dwarf: &Dwarf<EndianSlice<'data, RunTimeEndian>>,
    unit: &Unit<EndianSlice<'data, RunTimeEndian>, usize>,
    type_offset: DebugInfoOffset,
    current_path: String,
    current_address: u64,
    results: &mut Vec<BaseVariableInfo>,
    depth: usize,
    decl_file_name: Option<String>,
    decl_line_number: Option<u64>,
) {
    if depth > MAX_RECURSION_DEPTH {
        warn!("Max recursion depth reached for path: {}", current_path);
        results.push(BaseVariableInfo {
            name: format!("{}.<max_depth>", current_path),
            type_name: "RECURSION_LIMIT".into(),
            address: current_address,
            size: 0,
            file_name: decl_file_name,
            line_number: decl_line_number,
        });
        return;
    }

    let unit_offset = match type_offset.to_unit_offset(&unit.header) {
        Some(uo) => uo,
        None => return,
    };
    let type_die = match unit.entry(unit_offset) {
        Ok(die) => die,
        Err(_) => return,
    };

    let type_name_str = type_die
        .attr_value(gimli::DW_AT_name)
        .ok()
        .flatten()
        .and_then(|val| dwarf.attr_string(unit, val).ok())
        .map(|s| s.to_string_lossy().into_owned());

    let mut actual_byte_size = type_die
        .attr_value(gimli::DW_AT_byte_size)
        .ok()
        .flatten()
        .and_then(|a| a.udata_value());

    if actual_byte_size.is_none() || actual_byte_size == Some(0) {
        actual_byte_size = get_type_size(dwarf, unit, type_offset, 0);
    }
    let type_byte_size = actual_byte_size.unwrap_or(0);

    match type_die.tag() {
        gimli::DW_TAG_base_type => {
            results.push(BaseVariableInfo {
                name: current_path,
                type_name: type_name_str.unwrap_or_else(|| "base_type".into()),
                address: current_address,
                size: type_byte_size,
                file_name: decl_file_name,
                line_number: decl_line_number,
            });
        }
        gimli::DW_TAG_pointer_type | gimli::DW_TAG_reference_type => {
            results.push(BaseVariableInfo {
                name: current_path,
                type_name: type_name_str.unwrap_or_else(|| {
                    if type_die.tag() == gimli::DW_TAG_pointer_type {
                        "pointer".into()
                    } else {
                        "reference".into()
                    }
                }),
                address: current_address,
                size: unit.header.address_size() as u64,
                file_name: decl_file_name,
                line_number: decl_line_number,
            });
        }
        gimli::DW_TAG_array_type => {
            let element_type_offset_ref = match type_die.attr_value(gimli::DW_AT_type).ok().flatten()
            {
                Some(AttributeValue::UnitRef(offset)) => offset,
                _ => return,
            };
            let element_type_dio = match element_type_offset_ref.to_debug_info_offset(&unit.header)
            {
                Some(dio) => dio,
                None => return,
            };

            let element_byte_size = get_type_size(dwarf, unit, element_type_dio, 0).unwrap_or(0);
            if element_byte_size == 0 {
                return;
            }

            let mut total_elements = 0;
            let mut tree = unit
                .entries_tree(Some(type_die.offset()))
                .unwrap_or_else(|_| unit.entries_tree(None).unwrap());
            let mut children = tree.root().unwrap().children();
            while let Some(child_node) = children.next().unwrap_or(None) {
                let child = child_node.entry();
                if child.tag() == gimli::DW_TAG_subrange_type {
                    if let Some(count) = child
                        .attr_value(gimli::DW_AT_count)
                        .ok()
                        .flatten()
                        .and_then(|a| a.udata_value())
                    {
                        total_elements = count;
                        break;
                    }
                    if let Some(upper_bound) = child
                        .attr_value(gimli::DW_AT_upper_bound)
                        .ok()
                        .flatten()
                        .and_then(|a| a.udata_value())
                    {
                        let lower_bound = child
                            .attr_value(gimli::DW_AT_lower_bound)
                            .ok()
                            .flatten()
                            .and_then(|a| a.udata_value())
                            .unwrap_or(0);
                        total_elements = upper_bound.saturating_sub(lower_bound) + 1;
                        break;
                    }
                }
            }
            if total_elements == 0 {
                if type_byte_size > 0 {
                    total_elements = type_byte_size / element_byte_size;
                } else {
                    return;
                }
            }
            if total_elements == 0 {
                return;
            }

            let expand_limit = if total_elements > MAX_ARRAY_EXPAND_ELEMENTS {
                LARGE_ARRAY_PREVIEW_ELEMENTS
            } else {
                total_elements
            };

            for i in 0..expand_limit {
                walk_type_die(
                    dwarf,
                    unit,
                    element_type_dio,
                    format!("{}[{}]", current_path, i),
                    current_address + (i * element_byte_size),
                    results,
                    depth + 1,
                    decl_file_name.clone(),
                    decl_line_number,
                );
            }
        }
        gimli::DW_TAG_structure_type | gimli::DW_TAG_union_type | gimli::DW_TAG_class_type => {
            let name = type_name_str.unwrap_or_else(|| "anonymous_aggregate".into());
            let is_declaration = type_die
                .attr_value(gimli::DW_AT_declaration)
                .ok()
                .flatten()
                .map_or(false, |attr| matches!(attr, AttributeValue::Flag(true)));

            if is_declaration && type_byte_size == 0 {
                results.push(BaseVariableInfo {
                    name: current_path,
                    type_name: format!("incomplete {}", name),
                    address: current_address,
                    size: 0,
                    file_name: decl_file_name,
                    line_number: decl_line_number,
                });
                return;
            }

            let mut tree = unit
                .entries_tree(Some(type_die.offset()))
                .unwrap_or_else(|_| unit.entries_tree(None).unwrap());
            let mut children = tree.root().unwrap().children();
            let mut has_members = false;
            while let Some(child_node) = children.next().unwrap_or(None) {
                let member_die = child_node.entry();
                if member_die.tag() == gimli::DW_TAG_member {
                    has_members = true;
                    let member_name = member_die
                        .attr_value(gimli::DW_AT_name)
                        .ok()
                        .flatten()
                        .and_then(|val| dwarf.attr_string(unit, val).ok())
                        .map(|s| s.to_string_lossy().into_owned())
                        .unwrap_or_else(|| {
                            format!("<anon_member_offset_{:?}>", member_die.offset().0)
                        });

                    let member_type_offset_ref =
                        match member_die.attr_value(gimli::DW_AT_type).ok().flatten() {
                            Some(AttributeValue::UnitRef(offset)) => offset,
                            _ => continue,
                        };
                    let member_type_dio =
                        match member_type_offset_ref.to_debug_info_offset(&unit.header) {
                            Some(dio) => dio,
                            None => continue,
                        };

                    let member_offset_in_parent = member_die
                        .attr_value(gimli::DW_AT_data_member_location)
                        .ok()
                        .flatten()
                        .and_then(|val| evaluate_member_location_attr(val, unit.encoding()))
                        .unwrap_or(0);

                    walk_type_die(
                        dwarf,
                        unit,
                        member_type_dio,
                        format!("{}.{}", current_path, member_name),
                        current_address + member_offset_in_parent,
                        results,
                        depth + 1,
                        decl_file_name.clone(),
                        decl_line_number,
                    );
                }
            }
            if !has_members && type_byte_size > 0 {
                results.push(BaseVariableInfo {
                    name: current_path,
                    type_name: name,
                    address: current_address,
                    size: type_byte_size,
                    file_name: decl_file_name,
                    line_number: decl_line_number,
                });
            }
        }
        gimli::DW_TAG_typedef => {
            if let Some(AttributeValue::UnitRef(actual_type_offset_ref)) =
                type_die.attr_value(gimli::DW_AT_type).ok().flatten()
            {
                if let Some(actual_type_dio) =
                    actual_type_offset_ref.to_debug_info_offset(&unit.header)
                {
                    walk_type_die(
                        dwarf,
                        unit,
                        actual_type_dio,
                        current_path,
                        current_address,
                        results,
                        depth,
                        decl_file_name,
                        decl_line_number,
                    );
                }
            }
        }
        gimli::DW_TAG_enumeration_type => {
            results.push(BaseVariableInfo {
                name: current_path,
                type_name: type_name_str.unwrap_or_else(|| "enum".into()),
                address: current_address,
                size: type_byte_size,
                file_name: decl_file_name,
                line_number: decl_line_number,
            });
        }
        gimli::DW_TAG_const_type | gimli::DW_TAG_volatile_type | gimli::DW_TAG_restrict_type => {
            if let Some(AttributeValue::UnitRef(actual_type_offset_ref)) =
                type_die.attr_value(gimli::DW_AT_type).ok().flatten()
            {
                if let Some(actual_type_dio) =
                    actual_type_offset_ref.to_debug_info_offset(&unit.header)
                {
                    walk_type_die(
                        dwarf,
                        unit,
                        actual_type_dio,
                        current_path,
                        current_address,
                        results,
                        depth,
                        decl_file_name,
                        decl_line_number,
                    );
                }
            }
        }
        _ => {
            results.push(BaseVariableInfo {
                name: current_path,
                type_name: type_name_str.unwrap_or_else(|| format!("{:?}", type_die.tag())),
                address: current_address,
                size: type_byte_size,
                file_name: decl_file_name,
                line_number: decl_line_number,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use object::write::{Object as WriteObject, StandardSection, Symbol as WriteSymbol, SymbolSection};
    use object::{Architecture, BinaryFormat, Endianness, SymbolFlags, SymbolScope};

    fn build_minimal_arm_elf() -> Vec<u8> {
        let mut obj = WriteObject::new(BinaryFormat::Elf, Architecture::Arm, Endianness::Little);
        let data_section = obj.section_id(StandardSection::Data);
        obj.append_section_data(data_section, &[0u8; 128], 4);

        obj.add_symbol(WriteSymbol {
            name: b"_SEGGER_RTT".to_vec(),
            value: 16,
            size: 72,
            kind: SymbolKind::Data,
            scope: SymbolScope::Dynamic,
            weak: false,
            section: SymbolSection::Section(data_section),
            flags: SymbolFlags::None,
        });

        obj.add_symbol(WriteSymbol {
            name: b"g_motor_speed".to_vec(),
            value: 96,
            size: 4,
            kind: SymbolKind::Data,
            scope: SymbolScope::Dynamic,
            weak: false,
            section: SymbolSection::Section(data_section),
            flags: SymbolFlags::None,
        });

        obj.write().expect("write minimal ELF")
    }

    #[test]
    fn extracts_rtt_symbol_and_ram_regions() {
        let elf_bytes = build_minimal_arm_elf();
        let meta = extract_elf_metadata_native(&elf_bytes).expect("metadata ok");
        assert!(meta.is_little_endian);
        assert_eq!(meta.rtt_symbol_address, Some(16));
        assert_eq!(meta.rtt_symbol_size, Some(72));
        assert!(!meta.ram_regions.is_empty());
        assert!(meta.ram_regions[0].size >= 128);
    }

    #[test]
    fn falls_back_to_symtab_when_no_dwarf() {
        let elf_bytes = build_minimal_arm_elf();
        let vars = analyze_elf_variables_native(&elf_bytes).expect("vars ok");
        assert!(vars.iter().any(|v| v.name == "g_motor_speed" && v.size == 4));
        assert!(vars.iter().any(|v| v.name == "_SEGGER_RTT" && v.size == 72));
    }

    #[test]
    fn evaluates_dw_op_plus_uconst_member_offset() {
        // DW_OP_plus_uconst (0x23) followed by ULEB128(12)
        let raw_expr = [0x23u8, 12u8];
        let slice = EndianSlice::new(&raw_expr, RunTimeEndian::Little);
        let encoding = gimli::Encoding {
            format: gimli::Format::Dwarf32,
            version: 3,
            address_size: 4,
        };
        let offset = evaluate_member_offset_expr(Expression(slice), encoding);
        assert_eq!(offset, Some(12));
    }
}
