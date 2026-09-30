import { registerBackend, registerFrontend } from '../adapter.js';
import { laravelAdapter } from './laravel.js';
import { autoformAdapter, reactAdapter } from './typescript.js';

/**
 * The adapters that ship with udo-gen. Importing this module registers them;
 * a third-party stack registers its own the same way before calling
 * planAndGenerate().
 */
registerBackend(laravelAdapter);
registerFrontend(reactAdapter);
registerFrontend(autoformAdapter);

export { laravelAdapter, reactAdapter, autoformAdapter };
export { typescriptCore } from './typescript.js';
