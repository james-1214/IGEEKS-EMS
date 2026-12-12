// Node module-resolution hook: the Edge Functions import `npm:@supabase/supabase-js@2` (a Deno specifier).
// Under Node we route it to the in-memory fake so the real function code can run unmodified.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'npm:@supabase/supabase-js@2') return { url: new URL('./fake-supabase.mjs', import.meta.url).href, shortCircuit: true }
  return nextResolve(specifier, context)
}
