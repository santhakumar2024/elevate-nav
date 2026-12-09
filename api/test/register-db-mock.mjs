import { register } from 'node:module';

const inMemoryDbUrl = new URL('./in-memory-db.js', import.meta.url).href;

const hooksSource = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === './db.js' || specifier.endsWith('/src/db.js')) {
    return {
      url: ${JSON.stringify(inMemoryDbUrl)},
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
`;

register(`data:text/javascript,${encodeURIComponent(hooksSource)}`, import.meta.url);
