import { corsHeaders, json, serviceClient } from '../_shared/supabase.ts'

// Public read-only endpoint for AbyssWardrobeMod companion mod (`verify_jwt = false`).
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  try {
    const url = new URL(req.url)
    const playerRef = url.searchParams.get('player') ?? url.pathname.split('/').pop() ?? ''
    if (!playerRef) return json({ error: 'Missing player parameter' }, 400)
    const sb = serviceClient()
    const { data, error } = await sb.rpc('abyss_ingame_cosmetics', { p_player_ref: decodeURIComponent(playerRef) })
    if (error) return json({ error: error.message }, 500)
    if (data?.error) return json(data, 404)
    return json(data)
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500)
  }
})
