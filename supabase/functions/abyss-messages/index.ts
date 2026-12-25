import { corsHeaders, json, userClient } from '../_shared/supabase.ts'

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  try {
    const sb = userClient(req)
    const { data: authData, error: authErr } = await sb.auth.getUser()
    if (authErr || !authData.user) return json({ error: 'Unauthorized' }, 401)

    const body = await req.json().catch(() => ({}))
    const action = String(body.action ?? 'send')

    if (action === 'send') {
      const { data, error } = await sb.rpc('abyss_send_message', {
        p_to_id: body.toId,
        p_body: body.body,
        p_emoji: body.emoji ?? null,
      })
      return error ? json({ error: error.message }, 400) : json({ message: data }, 201)
    }
    if (action === 'read') {
      const { data, error } = await sb.rpc('abyss_mark_messages_read', { p_peer_id: body.peerId })
      return error ? json({ error: error.message }, 400) : json(data)
    }
    return json({ error: `Unsupported action: ${action}` }, 400)
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500)
  }
})
