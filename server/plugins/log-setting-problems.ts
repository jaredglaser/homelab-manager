import { definePlugin } from 'nitro';
import { logSettingProblems } from '../../src/lib/config/setting-problems';

export default definePlugin(() => logSettingProblems());
