import { definePlugin } from 'nitro';
import { exitOnShutdownSignals } from '../../src/lib/server-shutdown';

export default definePlugin(() => exitOnShutdownSignals());
