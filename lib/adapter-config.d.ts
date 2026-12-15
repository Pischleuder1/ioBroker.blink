// This file extends the AdapterConfig type from "@iobroker/types"
// using the actual properties present in io-package.json
// in order to provide typings for adapter.config properties

import { native } from '../io-package.json';

type _AdapterConfig = typeof native;

// Augment the globally declared type ioBroker.AdapterConfig
declare global {
	namespace ioBroker {
		interface AdapterConfig extends _AdapterConfig {
			// Do not enter anything here!
			battery_telegram_enabled?: boolean;
			battery_telegram_instance?: string;
			battery_telegram_users?: string;
			battery_pushover_enabled?: boolean;
			battery_pushover_instance?: string;
			battery_email_enabled?: boolean;
			battery_email_instance?: string;
			battery_email_to?: string;
			motionNotifyEnabled?: boolean;
			motionNotifyCooldownMinutes?: number | string;
			motion_telegram_enabled?: boolean;
			motion_telegram_instance?: string;
			motion_telegram_users?: string;
			motion_pushover_enabled?: boolean;
			motion_pushover_instance?: string;
			motion_email_enabled?: boolean;
			motion_email_instance?: string;
			motion_email_to?: string;
			streamEnabled?: boolean;
			streamToken?: string;
			streamPublicHost?: string;
			streamWiredIntervalSec?: number | string;
			streamBatteryIntervalSec?: number | string;
			streamBatteryIdleTimeoutSec?: number | string;
			streamBatteryMinLevel?: number | string;
			ffmpegPath?: string;
		}
	}
}

// this is required so the above AdapterConfig is found by TypeScript / type checking
export {};