/**
 * @file aresplot_mcu.h
 * @brief AresPlot MCU-side lightweight real-time variable monitoring & live tuning service.
 *        Transport-agnostic: works identically over UART DMA, USB CDC, or SEGGER RTT (SWD).
 */

#ifndef ARESPLOT_MCU_H
#define ARESPLOT_MCU_H

#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* --- User Configuration Macros (override via compiler -D flags if desired) --- */

#ifndef ARESPLOT_MAX_VARS_TO_MONITOR
#define ARESPLOT_MAX_VARS_TO_MONITOR (10)
#endif

#ifndef ARESPLOT_SHARED_BUFFER_SIZE
#define ARESPLOT_SHARED_BUFFER_SIZE (128)
#endif

#ifndef ARESPLOT_ENABLE_ERROR_REPORT
#define ARESPLOT_ENABLE_ERROR_REPORT (0)
#endif

#ifndef ARESPLOT_DEFAULT_SAMPLE_PERIOD_MS
#define ARESPLOT_DEFAULT_SAMPLE_PERIOD_MS (10)
#endif

/* --- AresPlot Binary Protocol Constants --- */
#define ARESPLOT_SOP (0xA5)
#define ARESPLOT_EOP (0x5A)

/* Host PC -> MCU Command IDs */
#define ARESPLOT_CMD_START_MONITOR    (0x01)
#define ARESPLOT_CMD_SET_VARIABLE     (0x02)
#define ARESPLOT_CMD_SET_SAMPLE_RATE  (0x03)

/* MCU -> Host PC Command IDs */
#define ARESPLOT_CMD_MONITOR_DATA     (0x81)
#define ARESPLOT_CMD_ACK              (0x82)
#if ARESPLOT_ENABLE_ERROR_REPORT
#define ARESPLOT_CMD_ERROR_REPORT     (0x8F)
#endif

typedef enum {
    ARES_TYPE_INT8    = 0x00,
    ARES_TYPE_UINT8   = 0x01,
    ARES_TYPE_INT16   = 0x02,
    ARES_TYPE_UINT16  = 0x03,
    ARES_TYPE_INT32   = 0x04,
    ARES_TYPE_UINT32  = 0x05,
    ARES_TYPE_FLOAT32 = 0x06,
    ARES_TYPE_FLOAT64 = 0x07,
    ARES_TYPE_BOOL    = 0x08
} aresplot_original_type_t;

typedef enum {
    ARES_STATUS_OK                      = 0x00,
    ARES_STATUS_ERROR_CHECKSUM          = 0x01,
    ARES_STATUS_ERROR_UNKNOWN_CMD       = 0x02,
    ARES_STATUS_ERROR_INVALID_PAYLOAD   = 0x03,
    ARES_STATUS_ERROR_ADDR_INVALID      = 0x04,
    ARES_STATUS_ERROR_TYPE_UNSUPPORTED  = 0x05,
    ARES_STATUS_ERROR_RATE_UNACHIEVABLE = 0x06,
    ARES_STATUS_ERROR_MCU_BUSY_OR_LIMIT = 0x07,
    ARES_STATUS_ERROR_GENERAL_FAIL      = 0xFF
} aresplot_ack_status_t;

typedef struct {
    void* ptr;
    aresplot_original_type_t type;
} aresplot_var_info_t;

/* --- User-Implemented Hardware / RTOS Port Callbacks --- */

/**
 * @brief Transmit a complete AresPlot frame over UART DMA, USB CDC, or SEGGER RTT Up-Buffer.
 */
void aresplot_user_send_packet(const uint8_t* data, uint16_t length);

/**
 * @brief Return monotonically increasing system millisecond tick (e.g., HAL_GetTick() / xTaskGetTickCount()).
 */
uint32_t aresplot_user_get_tick_ms(void);

/**
 * @brief Enter short critical section protecting monitor variable table updates.
 */
void aresplot_user_critical_enter(void);

/**
 * @brief Exit short critical section.
 */
void aresplot_user_critical_exit(void);

/* --- AresPlot Public Service API --- */

void aresplot_init(void);
void aresplot_rx_feed_byte(uint8_t byte);
void aresplot_rx_feed_packet(const uint8_t* data, uint16_t length);
void aresplot_service_tick(void);

#if ARESPLOT_ENABLE_ERROR_REPORT
int aresplot_report_error(uint8_t error_code, const char* message, uint8_t msg_len);
#endif

#ifdef __cplusplus
}
#endif

#endif /* ARESPLOT_MCU_H */
