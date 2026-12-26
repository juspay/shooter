// See https://svelte.dev/docs/kit/types#app.d.ts
// Types event.platform.req, which adapter-node provides.
/// <reference types="@sveltejs/adapter-node" />

declare global {
  interface ShooterBridge {
    getApnsToken?: () => string;
    getConfig?: () => string;
    getDeviceId?: () => string;
    getDeviceName?: () => string;
    getEnvironment?: () => string;
    getFcmToken?: () => string;
    getPlatform?: () => string;
    haptic?: (kind: string) => void;
    saveConfig?: (config: string) => void;
    scanner?: ShooterBridgeScanner;
  }

  interface ShooterBridgeScanner {
    scan: () => Promise<string>;
  }

  // Window must use interface — TypeScript requires it for declaration merging
  interface Window {
    handleNativeResponse?: (callbackId: string, response: string) => void;
    ShooterBridge?: ShooterBridge;
    ShooterNativeBridge?: ShooterBridge;
  }
}

export {};
