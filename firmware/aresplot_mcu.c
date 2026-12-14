/**
 * @file aresplot_mcu.c
 * @brief AresPlot MCU-side protocol state machine, variable sampler, and live memory writer.
 */

#include "aresplot_mcu.h"
#include <string.h>

typedef enum {
    ARES_RX_STATE_WAIT_SOP,
    ARES_RX_STATE_WAIT_CMD,
    ARES_RX_STATE_WAIT_LEN1,
    ARES_RX_STATE_WAIT_LEN2,
    ARES_RX_STATE_WAIT_PAYLOAD,
    ARES_RX_STATE_WAIT_CHECKSUM,
    ARES_RX_STATE_WAIT_EOP
} aresplot_rx_state_t;

static volatile aresplot_rx_state_t g_rx_state;
static uint8_t  g_rx_payload_buffer[ARESPLOT_SHARED_BUFFER_SIZE];
static uint16_t g_rx_payload_len;
static uint16_t g_rx_payload_idx;
static uint8_t  g_rx_cmd;
static uint8_t  g_rx_checksum_calculated;

static aresplot_var_info_t g_monitor_vars[ARESPLOT_MAX_VARS_TO_MONITOR];
static uint8_t g_num_monitor_vars;
static volatile uint8_t g_monitoring_active;

static uint32_t g_sample_period_ms;
static uint32_t g_last_sample_time_ms;

static uint8_t g_tx_assembly_buffer[ARESPLOT_SHARED_BUFFER_SIZE];

static volatile uint8_t g_ack_pending;
static uint8_t  g_ack_cmd_to_ack;
static aresplot_ack_status_t g_ack_status_to_send;
static uint8_t  g_ack_max_monitor_vars;

#if ARESPLOT_ENABLE_ERROR_REPORT
static volatile uint8_t g_error_report_pending;
static uint8_t  g_error_report_code_to_send;
static char     g_error_report_msg_to_send[ARESPLOT_SHARED_BUFFER_SIZE - 7];
static uint8_t  g_error_report_msg_len_to_send;
#endif

static uint8_t calculate_checksum(uint8_t cmd, uint16_t len, const uint8_t* payload) {
    uint8_t checksum = 0;
    checksum ^= cmd;
    checksum ^= (uint8_t)(len & 0xFF);
    checksum ^= (uint8_t)((len >> 8) & 0xFF);
    for (uint16_t i = 0; i < len; ++i) {
        checksum ^= payload[i];
    }
    return checksum;
}

static void assemble_and_send_frame_internal(uint8_t cmd, const uint8_t* payload, uint16_t len) {
    uint16_t frame_idx = 0;
    uint16_t total_frame_len = (uint16_t)(1 + 1 + 2 + len + 1 + 1);

    if (total_frame_len > ARESPLOT_SHARED_BUFFER_SIZE) {
        return;
    }

    g_tx_assembly_buffer[frame_idx++] = ARESPLOT_SOP;
    g_tx_assembly_buffer[frame_idx++] = cmd;
    g_tx_assembly_buffer[frame_idx++] = (uint8_t)(len & 0xFF);
    g_tx_assembly_buffer[frame_idx++] = (uint8_t)((len >> 8) & 0xFF);
    if (payload && len > 0) {
        memcpy(&g_tx_assembly_buffer[frame_idx], payload, len);
        frame_idx = (uint16_t)(frame_idx + len);
    }
    g_tx_assembly_buffer[frame_idx++] = calculate_checksum(cmd, len, payload);
    g_tx_assembly_buffer[frame_idx++] = ARESPLOT_EOP;

    aresplot_user_send_packet(g_tx_assembly_buffer, frame_idx);
}

static void queue_ack_response(
    uint8_t ack_cmd_id,
    aresplot_ack_status_t status,
    uint8_t max_monitor_vars
) {
    aresplot_user_critical_enter();
    g_ack_cmd_to_ack = ack_cmd_id;
    g_ack_status_to_send = status;
    g_ack_max_monitor_vars = max_monitor_vars;
    g_ack_pending = 1;
    aresplot_user_critical_exit();
}

static void handle_cmd_start_monitor(void) {
    if (g_rx_payload_len < 1) {
        queue_ack_response(
            ARESPLOT_CMD_START_MONITOR,
            ARES_STATUS_ERROR_INVALID_PAYLOAD,
            ARESPLOT_MAX_VARS_TO_MONITOR
        );
        return;
    }

    uint8_t num_vars_requested = g_rx_payload_buffer[0];
    aresplot_ack_status_t status = ARES_STATUS_OK;

    aresplot_user_critical_enter();
    g_monitoring_active = 0;
    g_num_monitor_vars = 0;

    if (num_vars_requested == 0) {
        status = ARES_STATUS_OK;
    } else if (num_vars_requested > ARESPLOT_MAX_VARS_TO_MONITOR) {
        status = ARES_STATUS_ERROR_MCU_BUSY_OR_LIMIT;
    } else if (g_rx_payload_len != (uint16_t)(1 + num_vars_requested * 5)) {
        status = ARES_STATUS_ERROR_INVALID_PAYLOAD;
    } else {
        g_num_monitor_vars = num_vars_requested;
        for (uint8_t i = 0; i < g_num_monitor_vars; ++i) {
            uint8_t* p_var = &g_rx_payload_buffer[1 + i * 5];
            uint32_t temp_addr = (uint32_t)p_var[0] |
                                 ((uint32_t)p_var[1] << 8) |
                                 ((uint32_t)p_var[2] << 16) |
                                 ((uint32_t)p_var[3] << 24);
            g_monitor_vars[i].ptr = (void*)(uintptr_t)temp_addr;
            g_monitor_vars[i].type = (aresplot_original_type_t)p_var[4];
        }
        g_monitoring_active = 1;
        g_last_sample_time_ms = aresplot_user_get_tick_ms();
        status = ARES_STATUS_OK;
    }
    aresplot_user_critical_exit();

    queue_ack_response(ARESPLOT_CMD_START_MONITOR, status, ARESPLOT_MAX_VARS_TO_MONITOR);
}

static void handle_cmd_set_variable(void) {
    if (g_rx_payload_len != 9) {
        queue_ack_response(ARESPLOT_CMD_SET_VARIABLE, ARES_STATUS_ERROR_INVALID_PAYLOAD, 0);
        return;
    }

    uint8_t* p_payload = g_rx_payload_buffer;
    uint32_t temp_addr = (uint32_t)p_payload[0] |
                         ((uint32_t)p_payload[1] << 8) |
                         ((uint32_t)p_payload[2] << 16) |
                         ((uint32_t)p_payload[3] << 24);
    void* addr = (void*)(uintptr_t)temp_addr;
    aresplot_original_type_t original_type = (aresplot_original_type_t)p_payload[4];

    float float_val = 0.0f;
    memcpy(&float_val, &p_payload[5], sizeof(float));

    aresplot_user_critical_enter();
    switch (original_type) {
        case ARES_TYPE_INT8:    *(volatile int8_t*)addr = (int8_t)float_val; break;
        case ARES_TYPE_UINT8:   *(volatile uint8_t*)addr = (uint8_t)float_val; break;
        case ARES_TYPE_INT16:   *(volatile int16_t*)addr = (int16_t)float_val; break;
        case ARES_TYPE_UINT16:  *(volatile uint16_t*)addr = (uint16_t)float_val; break;
        case ARES_TYPE_INT32:   *(volatile int32_t*)addr = (int32_t)float_val; break;
        case ARES_TYPE_UINT32:  *(volatile uint32_t*)addr = (uint32_t)float_val; break;
        case ARES_TYPE_FLOAT32: *(volatile float*)addr = float_val; break;
        case ARES_TYPE_FLOAT64: *(volatile double*)addr = (double)float_val; break;
        case ARES_TYPE_BOOL:    *(volatile uint8_t*)addr = (float_val != 0.0f) ? 1U : 0U; break;
        default:
            aresplot_user_critical_exit();
            queue_ack_response(ARESPLOT_CMD_SET_VARIABLE, ARES_STATUS_ERROR_TYPE_UNSUPPORTED, 0);
            return;
    }
    aresplot_user_critical_exit();
    queue_ack_response(ARESPLOT_CMD_SET_VARIABLE, ARES_STATUS_OK, 0);
}

static void handle_cmd_set_sample_rate(void) {
    if (g_rx_payload_len != 4) {
        queue_ack_response(ARESPLOT_CMD_SET_SAMPLE_RATE, ARES_STATUS_ERROR_INVALID_PAYLOAD, 0);
        return;
    }

    uint8_t* p_payload = g_rx_payload_buffer;
    uint32_t rate_hz = (uint32_t)p_payload[0] |
                       ((uint32_t)p_payload[1] << 8) |
                       ((uint32_t)p_payload[2] << 16) |
                       ((uint32_t)p_payload[3] << 24);

    aresplot_user_critical_enter();
    if (rate_hz == 0) {
        g_sample_period_ms = ARESPLOT_DEFAULT_SAMPLE_PERIOD_MS;
    } else {
        uint32_t period_ms = 1000U / rate_hz;
        if (period_ms == 0U) period_ms = 1U;
        g_sample_period_ms = period_ms;
    }
    g_last_sample_time_ms = aresplot_user_get_tick_ms();
    aresplot_user_critical_exit();

    queue_ack_response(ARESPLOT_CMD_SET_SAMPLE_RATE, ARES_STATUS_OK, 0);
}

static void process_received_frame(void) {
    switch (g_rx_cmd) {
        case ARESPLOT_CMD_START_MONITOR:
            handle_cmd_start_monitor();
            break;
        case ARESPLOT_CMD_SET_VARIABLE:
            handle_cmd_set_variable();
            break;
        case ARESPLOT_CMD_SET_SAMPLE_RATE:
            handle_cmd_set_sample_rate();
            break;
        default:
            queue_ack_response(g_rx_cmd, ARES_STATUS_ERROR_UNKNOWN_CMD, 0);
            break;
    }
}

void aresplot_init(void) {
    g_rx_state = ARES_RX_STATE_WAIT_SOP;
    g_num_monitor_vars = 0;
    g_monitoring_active = 0;
    g_sample_period_ms = ARESPLOT_DEFAULT_SAMPLE_PERIOD_MS;
    g_last_sample_time_ms = 0;
    g_ack_pending = 0;
#if ARESPLOT_ENABLE_ERROR_REPORT
    g_error_report_pending = 0;
#endif
}

void aresplot_rx_feed_byte(uint8_t byte) {
    switch (g_rx_state) {
        case ARES_RX_STATE_WAIT_SOP:
            if (byte == ARESPLOT_SOP) {
                g_rx_state = ARES_RX_STATE_WAIT_CMD;
                g_rx_checksum_calculated = 0;
            }
            break;

        case ARES_RX_STATE_WAIT_CMD:
            g_rx_cmd = byte;
            g_rx_checksum_calculated ^= byte;
            g_rx_state = ARES_RX_STATE_WAIT_LEN1;
            break;

        case ARES_RX_STATE_WAIT_LEN1:
            g_rx_payload_len = byte;
            g_rx_checksum_calculated ^= byte;
            g_rx_state = ARES_RX_STATE_WAIT_LEN2;
            break;

        case ARES_RX_STATE_WAIT_LEN2:
            g_rx_payload_len |= (uint16_t)((uint16_t)byte << 8);
            g_rx_checksum_calculated ^= byte;
            if (g_rx_payload_len > sizeof(g_rx_payload_buffer)) {
                g_rx_state = ARES_RX_STATE_WAIT_SOP;
            } else if (g_rx_payload_len == 0) {
                g_rx_state = ARES_RX_STATE_WAIT_CHECKSUM;
            } else {
                g_rx_payload_idx = 0;
                g_rx_state = ARES_RX_STATE_WAIT_PAYLOAD;
            }
            break;

        case ARES_RX_STATE_WAIT_PAYLOAD:
            g_rx_payload_buffer[g_rx_payload_idx++] = byte;
            g_rx_checksum_calculated ^= byte;
            if (g_rx_payload_idx >= g_rx_payload_len) {
                g_rx_state = ARES_RX_STATE_WAIT_CHECKSUM;
            }
            break;

        case ARES_RX_STATE_WAIT_CHECKSUM:
            if (byte == g_rx_checksum_calculated) {
                g_rx_state = ARES_RX_STATE_WAIT_EOP;
            } else {
                queue_ack_response(g_rx_cmd, ARES_STATUS_ERROR_CHECKSUM, 0);
                g_rx_state = ARES_RX_STATE_WAIT_SOP;
            }
            break;

        case ARES_RX_STATE_WAIT_EOP:
            if (byte == ARESPLOT_EOP) {
                process_received_frame();
            }
            g_rx_state = ARES_RX_STATE_WAIT_SOP;
            break;

        default:
            g_rx_state = ARES_RX_STATE_WAIT_SOP;
            break;
    }
}

void aresplot_rx_feed_packet(const uint8_t* data, uint16_t length) {
    for (uint16_t i = 0; i < length; ++i) {
        aresplot_rx_feed_byte(data[i]);
    }
}

static void send_monitor_data_payload_assembly(uint8_t* out_payload_buffer, uint16_t* out_payload_len) {
    uint16_t payload_idx = 0;
    uint8_t current_num_vars = 0;
    aresplot_var_info_t local_monitor_vars[ARESPLOT_MAX_VARS_TO_MONITOR];

    aresplot_user_critical_enter();
    if (!g_monitoring_active || g_num_monitor_vars == 0) {
        aresplot_user_critical_exit();
        *out_payload_len = 0;
        return;
    }
    current_num_vars = g_num_monitor_vars;
    for (uint8_t i = 0; i < current_num_vars; ++i) {
        local_monitor_vars[i] = g_monitor_vars[i];
    }
    aresplot_user_critical_exit();

    uint32_t timestamp = aresplot_user_get_tick_ms();
    out_payload_buffer[payload_idx++] = (uint8_t)(timestamp & 0xFF);
    out_payload_buffer[payload_idx++] = (uint8_t)((timestamp >> 8) & 0xFF);
    out_payload_buffer[payload_idx++] = (uint8_t)((timestamp >> 16) & 0xFF);
    out_payload_buffer[payload_idx++] = (uint8_t)((timestamp >> 24) & 0xFF);

    for (uint8_t i = 0; i < current_num_vars; ++i) {
        float temp_float_val = 0.0f;
        if (local_monitor_vars[i].ptr != NULL) {
            switch (local_monitor_vars[i].type) {
                case ARES_TYPE_INT8:    temp_float_val = (float)(*(volatile int8_t*)local_monitor_vars[i].ptr); break;
                case ARES_TYPE_UINT8:   temp_float_val = (float)(*(volatile uint8_t*)local_monitor_vars[i].ptr); break;
                case ARES_TYPE_INT16:   temp_float_val = (float)(*(volatile int16_t*)local_monitor_vars[i].ptr); break;
                case ARES_TYPE_UINT16:  temp_float_val = (float)(*(volatile uint16_t*)local_monitor_vars[i].ptr); break;
                case ARES_TYPE_INT32:   temp_float_val = (float)(*(volatile int32_t*)local_monitor_vars[i].ptr); break;
                case ARES_TYPE_UINT32:  temp_float_val = (float)(*(volatile uint32_t*)local_monitor_vars[i].ptr); break;
                case ARES_TYPE_FLOAT32: temp_float_val = (*(volatile float*)local_monitor_vars[i].ptr); break;
                case ARES_TYPE_FLOAT64: temp_float_val = (float)(*(volatile double*)local_monitor_vars[i].ptr); break;
                case ARES_TYPE_BOOL:    temp_float_val = (*(volatile uint8_t*)local_monitor_vars[i].ptr) ? 1.0f : 0.0f; break;
                default: temp_float_val = 0.0f; break;
            }
        }
        memcpy(&out_payload_buffer[payload_idx], &temp_float_val, sizeof(float));
        payload_idx = (uint16_t)(payload_idx + 4U);
    }
    *out_payload_len = (uint16_t)(4U + current_num_vars * 4U);
}

void aresplot_service_tick(void) {
    uint8_t ack_cmd_to_process = 0;
    aresplot_ack_status_t status_to_process = ARES_STATUS_OK;
    uint8_t max_monitor_vars_to_process = 0;
    uint8_t process_ack = 0;

#if ARESPLOT_ENABLE_ERROR_REPORT
    uint8_t error_code_to_process = 0;
    char error_msg_to_process[ARESPLOT_SHARED_BUFFER_SIZE - 7];
    uint8_t error_msg_len_to_process = 0;
    uint8_t process_error_report = 0;
#endif

    aresplot_user_critical_enter();
    if (g_ack_pending) {
        ack_cmd_to_process = g_ack_cmd_to_ack;
        status_to_process = g_ack_status_to_send;
        max_monitor_vars_to_process = g_ack_max_monitor_vars;
        process_ack = 1;
        g_ack_pending = 0;
    }
    aresplot_user_critical_exit();

    if (process_ack) {
        uint8_t ack_payload[3];
        uint8_t ack_payload_len = 2;
        ack_payload[0] = ack_cmd_to_process;
        ack_payload[1] = (uint8_t)status_to_process;
        if (max_monitor_vars_to_process > 0) {
            ack_payload[2] = max_monitor_vars_to_process;
            ack_payload_len = 3;
        }
        assemble_and_send_frame_internal(ARESPLOT_CMD_ACK, ack_payload, ack_payload_len);
    }

#if ARESPLOT_ENABLE_ERROR_REPORT
    aresplot_user_critical_enter();
    if (g_error_report_pending) {
        error_code_to_process = g_error_report_code_to_send;
        memcpy(error_msg_to_process, g_error_report_msg_to_send, g_error_report_msg_len_to_send);
        error_msg_len_to_process = g_error_report_msg_len_to_send;
        process_error_report = 1;
        g_error_report_pending = 0;
    }
    aresplot_user_critical_exit();

    if (process_error_report) {
        uint8_t error_payload[1 + ARESPLOT_SHARED_BUFFER_SIZE - 7];
        uint16_t error_payload_len = (uint16_t)(1U + error_msg_len_to_process);
        error_payload[0] = error_code_to_process;
        if (error_msg_len_to_process > 0) {
            memcpy(&error_payload[1], error_msg_to_process, error_msg_len_to_process);
        }
        assemble_and_send_frame_internal(ARESPLOT_CMD_ERROR_REPORT, error_payload, error_payload_len);
    }
#endif

    if (g_monitoring_active && g_num_monitor_vars > 0) {
        uint32_t current_time_ms = aresplot_user_get_tick_ms();
        aresplot_user_critical_enter();
        uint32_t last_sample = g_last_sample_time_ms;
        uint32_t sample_period = g_sample_period_ms;
        aresplot_user_critical_exit();

        uint32_t time_diff = (current_time_ms >= last_sample)
            ? (current_time_ms - last_sample)
            : ((0xFFFFFFFFU - last_sample) + current_time_ms + 1U);

        if (time_diff >= sample_period) {
            uint8_t monitor_data_payload[4 + ARESPLOT_MAX_VARS_TO_MONITOR * 4];
            uint16_t monitor_data_payload_len = 0;
            send_monitor_data_payload_assembly(monitor_data_payload, &monitor_data_payload_len);
            if (monitor_data_payload_len > 0) {
                assemble_and_send_frame_internal(
                    ARESPLOT_CMD_MONITOR_DATA,
                    monitor_data_payload,
                    monitor_data_payload_len
                );
            }
            aresplot_user_critical_enter();
            g_last_sample_time_ms = current_time_ms;
            aresplot_user_critical_exit();
        }
    }
}

#if ARESPLOT_ENABLE_ERROR_REPORT
int aresplot_report_error(uint8_t error_code, const char* message, uint8_t msg_len) {
    aresplot_user_critical_enter();
    if (g_error_report_pending) {
        aresplot_user_critical_exit();
        return 0;
    }
    if (msg_len >= sizeof(g_error_report_msg_to_send)) {
        msg_len = (uint8_t)(sizeof(g_error_report_msg_to_send) - 1U);
    }
    g_error_report_code_to_send = error_code;
    if (message && msg_len > 0) {
        memcpy(g_error_report_msg_to_send, message, msg_len);
        g_error_report_msg_len_to_send = msg_len;
    } else {
        g_error_report_msg_len_to_send = 0;
    }
    g_error_report_pending = 1;
    aresplot_user_critical_exit();
    return 1;
}
#endif
