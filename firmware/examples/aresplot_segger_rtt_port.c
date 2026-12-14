/**
 * @file aresplot_segger_rtt_port.c
 * @brief Drop-in MCU porting example connecting AresPlot to SEGGER RTT over SWD
 *        (ST-Link V2/V3 or CMSIS-DAP v1/v2 via WebUSB / WebHID in ARES Plotter).
 *
 * Integration Steps:
 * 1. Add SEGGER_RTT.c / SEGGER_RTT.h, aresplot_mcu.c, aresplot_mcu.h, and this file to your MCU project.
 * 2. Call `aresplot_rtt_port_init()` once during boot (after SysTick / HAL_Init).
 * 3. Call `aresplot_rtt_port_poll()` periodically in your main loop or a 1 kHz RTOS telemetry task.
 * 4. Compile your firmware with debug info (`-g`) and load the `.elf` in ARES Plotter:
 *    ARES Plotter automatically locates `_SEGGER_RTT` in O(1) and streams variables without UART wiring!
 */

#include "../aresplot_mcu.h"
#include "SEGGER_RTT.h"

/*
 * Choose RTT channel index:
 * - Set to 0 to share default SEGGER RTT Channel 0 ("Terminal").
 * - Set to 1 (recommended if Channel 0 is already used for printf logs; ensure
 *   SEGGER_RTT_MAX_NUM_UP_BUFFERS >= 2 and SEGGER_RTT_MAX_NUM_DOWN_BUFFERS >= 2 in SEGGER_RTT_Conf.h).
 */
#ifndef ARESPLOT_RTT_CHANNEL
#define ARESPLOT_RTT_CHANNEL (0U)
#endif

#if (ARESPLOT_RTT_CHANNEL > 0U)
static uint8_t s_ares_rtt_up_buf[2048];
static uint8_t s_ares_rtt_down_buf[256];
#endif

/* Replace with HAL_GetTick() on STM32 or xTaskGetTickCount() on FreeRTOS */
extern uint32_t HAL_GetTick(void);

/* Cortex-M interrupt-safe critical section helpers (adjust for your CMSIS header if needed) */
#if defined(__GNUC__) || defined(__clang__)
static uint32_t s_primask_state = 0;
void aresplot_user_critical_enter(void) {
    uint32_t primask;
    __asm volatile("mrs %0, primask\n cpsid i" : "=r"(primask) :: "memory");
    s_primask_state = primask;
}
void aresplot_user_critical_exit(void) {
    if ((s_primask_state & 1U) == 0U) {
        __asm volatile("cpsie i" ::: "memory");
    }
}
#else
void aresplot_user_critical_enter(void) {}
void aresplot_user_critical_exit(void) {}
#endif

uint32_t aresplot_user_get_tick_ms(void) {
    return HAL_GetTick();
}

void aresplot_user_send_packet(const uint8_t* data, uint16_t length) {
    /* Non-blocking write into RTT Up-Buffer: never stalls real-time motor/control ISRs if debugger detaches */
    SEGGER_RTT_WriteNoLock(ARESPLOT_RTT_CHANNEL, data, (unsigned)length);
}

/**
 * @brief Initialize SEGGER RTT channel & AresPlot state machine.
 */
void aresplot_rtt_port_init(void) {
    SEGGER_RTT_Init();

#if (ARESPLOT_RTT_CHANNEL > 0U)
    SEGGER_RTT_ConfigUpBuffer(
        ARESPLOT_RTT_CHANNEL,
        "AresPlotUp",
        s_ares_rtt_up_buf,
        sizeof(s_ares_rtt_up_buf),
        SEGGER_RTT_MODE_NO_BLOCK_SKIP
    );
    SEGGER_RTT_ConfigDownBuffer(
        ARESPLOT_RTT_CHANNEL,
        "AresPlotDown",
        s_ares_rtt_down_buf,
        sizeof(s_ares_rtt_down_buf),
        SEGGER_RTT_MODE_NO_BLOCK_SKIP
    );
#else
    SEGGER_RTT_SetFlagsUpBuffer(0U, SEGGER_RTT_MODE_NO_BLOCK_SKIP);
#endif

    aresplot_init();
}

/**
 * @brief Drain incoming AresPlot commands from RTT Down-Buffer and run periodic sampling tick.
 *        Call from main while(1) loop or a 1ms RTOS task.
 */
void aresplot_rtt_port_poll(void) {
    uint8_t rx_chunk[64];
    unsigned bytes_read = SEGGER_RTT_Read(ARESPLOT_RTT_CHANNEL, rx_chunk, sizeof(rx_chunk));
    while (bytes_read > 0U) {
        aresplot_rx_feed_packet(rx_chunk, (uint16_t)bytes_read);
        bytes_read = SEGGER_RTT_Read(ARESPLOT_RTT_CHANNEL, rx_chunk, sizeof(rx_chunk));
    }

    aresplot_service_tick();
}
