declare const __PLOTTER_HARDWARE_ONLY__: boolean;

export const hardwareOnly =
  typeof __PLOTTER_HARDWARE_ONLY__ !== 'undefined' && __PLOTTER_HARDWARE_ONLY__;
export const availableSources = hardwareOnly
  ? ['webserial', 'rtt']
  : ['simulated', 'webserial', 'rtt'];
