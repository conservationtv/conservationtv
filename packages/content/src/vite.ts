import path from 'node:path';
import type { EnvironmentModuleNode, Plugin } from 'vite';
import { compileDocuments, documentPaths, summariesOf, type Compilation } from './compiler.ts';

export { documentPaths };

// The Vite plugin: compiles the content folder's documents at build time and serves them as virtual modules.
//
//   virtual:docs                  `documents`, every document's summary, and `loadDocument(id)`
//   virtual:docs/document/<id>    one document's parts, as its default export, loaded on demand
//
// Each document is its own module, so a page bundles only the one it shows. Types for both are in src/virtual.d.ts.
// Started from content-vault's plugin (~/Developer/blog/packages/vite): its shell and dev reloading are kept; its
// parser, its per-document components and its generated declarations are replaced by the build-time parts tree.

export interface ContentOptions {
  /** The content folder, absolute or relative to Vite's root. */
  readonly root: string;
  /** Where documents live in the app, without a trailing slash: `/docs`. */
  readonly base: string;
}

const INDEX_ID = 'virtual:docs';
const DOCUMENT_PREFIX = 'virtual:docs/document/';
const RESOLVED_INDEX_ID = `\0${INDEX_ID}`;
const RESOLVED_DOCUMENT_PREFIX = `\0${DOCUMENT_PREFIX}`;

function isInside(root: string, filePath: string): boolean {
  const relative = path.relative(root, filePath);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function indexModule(compilation: Compilation): string {
  const loaders = compilation.documents
    .map(
      document => `  [${JSON.stringify(document.id)}, () => import(${JSON.stringify(DOCUMENT_PREFIX + document.id)})]`
    )
    .join(',\n');
  return [
    `export const documents = ${JSON.stringify(summariesOf(compilation.documents))};`,
    `const loaders = new Map([\n${loaders}\n]);`,
    'export async function loadDocument(id) {',
    '  const load = loaders.get(id);',
    '  if (!load) return null;',
    '  const module = await load();',
    '  return module.default;',
    '}',
    ''
  ].join('\n');
}

function documentModule(compilation: Compilation, id: string): string {
  const document = compilation.documents.find(candidate => candidate.id === id);
  if (!document) throw new Error(`No document "${id}" in the content folder`);
  return `export default ${JSON.stringify(document)};\n`;
}

export function content(options: ContentOptions): Plugin {
  let root = '';
  let isBuild = false;
  // The latest compilation, shared by every module that asks until a document changes; undefined until then.
  let compilation: Promise<Compilation> | undefined = undefined;

  const compile = (): Promise<Compilation> => {
    if (!compilation) compilation = compileDocuments({ root, base: options.base });
    return compilation;
  };

  return {
    name: 'conservationtv-content',
    enforce: 'pre',

    configResolved(resolved) {
      root = path.resolve(resolved.root, options.root);
      isBuild = resolved.command === 'build';
    },

    configureServer(server) {
      server.watcher.add(root);
    },

    resolveId(id) {
      if (id === INDEX_ID) return RESOLVED_INDEX_ID;
      if (id.startsWith(DOCUMENT_PREFIX)) return `\0${id}`;
      return undefined;
    },

    async load(id) {
      if (id !== RESOLVED_INDEX_ID && !id.startsWith(RESOLVED_DOCUMENT_PREFIX)) return undefined;
      const compiled = await compile();
      // Vite 8 treats addWatchFile() in a dev load hook as an import; in dev the server's watcher has the folder.
      if (isBuild) for (const file of compiled.files) this.addWatchFile(file);
      if (id === RESOLVED_INDEX_ID) return indexModule(compiled);
      return documentModule(compiled, id.slice(RESOLVED_DOCUMENT_PREFIX.length));
    },

    watchChange(id) {
      if (isInside(root, path.resolve(id))) compilation = undefined;
    },

    /** A document changed: compile again, and reload the page, as a changed link can affect any document. */
    hotUpdate(context) {
      const file = path.resolve(context.file);
      if (!isInside(root, file) || !file.endsWith('.md')) return undefined;
      compilation = undefined;
      const graph = this.environment.moduleGraph;
      const modules = [...graph.idToModuleMap.values()].filter(
        module => module.id === RESOLVED_INDEX_ID || module.id?.startsWith(RESOLVED_DOCUMENT_PREFIX)
      );
      const invalidated = new Set<EnvironmentModuleNode>();
      for (const module of modules) graph.invalidateModule(module, invalidated, context.timestamp, true);
      if (this.environment.name !== 'client') return modules;
      this.environment.hot.send({ type: 'full-reload' });
      return [];
    }
  };
}
