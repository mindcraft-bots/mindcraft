// Makes the project's folder the working folder, wherever the program was started from. The bots' files, the
// saved sessions and the paths in settings.js are all written relative to it. Imported first by main.js, so
// that it has run before any other module reads or writes a file.

import path from 'path';
import { fileURLToPath } from 'url';

const project_dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
if (path.resolve(process.cwd()) !== project_dir) process.chdir(project_dir);
