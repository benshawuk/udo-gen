import { registerBackend, registerFrontend } from '../adapter.js';
import { laravelAdapter } from './laravel.js';
import { laravelGoAdapter } from './laravel-go.js';
import { laravelRustAdapter } from './laravel-rust.js';
import { autoformAdapter, reactAdapter } from './typescript.js';

/**
 * The adapters that ship with udo-gen. Importing this module registers them;
 * a third-party stack registers its own the same way before calling
 * planAndGenerate().
 */
registerBackend(laravelAdapter);
registerBackend(laravelGoAdapter);
registerBackend(laravelRustAdapter);
registerFrontend(reactAdapter);
registerFrontend(autoformAdapter);

export { laravelAdapter, laravelGoAdapter, laravelRustAdapter, reactAdapter, autoformAdapter };
export { typescriptCore } from './typescript.js';
