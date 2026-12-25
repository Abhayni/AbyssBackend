import { corsHeaders, json, userClient } from '../_shared/supabase.ts'

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  try {
    const sb = userClient(req)
    const { data: authData, error: authErr } = await sb.auth.getUser()
    if (authErr || !authData.user) return json({ error: 'Unauthorized' }, 401)

    const body = req.method === 'GET' ? {} : await req.json().catch(() => ({}))
    const action = body.action ?? new URL(req.url).searchParams.get('action') ?? 'list'

    if (action === 'search') {
      const q = String(body.q ?? new URL(req.url).searchParams.get('q') ?? '').trim()
      if (q.length < 2) return json({ results: [] })
      const { data, error } = await sb
        .from('profiles')
        .select('id, abyss_id, username, display_name, equipped, avatar_url')
        .or(`username.ilike.%${q}%,abyss_id.ilike.%${q}%`)
        .neq('id', authData.user.id)
        .limit(20)
      if (error) return json({ error: error.message }, 400)
      return json({ results: data })
    }
    if (action === 'request') {
      const { data, error } = await sb.rpc('abyss_send_friend_request', { p_target_ref: String(body.targetRef ?? body.abyssId ?? body.username ?? '') })
      return error ? json({ error: error.message }, 400) : json(data, 201)
    }
    if (action === 'accept' || action === 'reject' || action === 'cancel') {
      const { data, error } = await sb.rpc('abyss_respond_friend_request', { p_request_id: body.requestId, p_action: action })
      return error ? json({ error: error.message }, 400) : json(data)
    }
    if (action === 'remove') {
      const { data, error } = await sb.rpc('abyss_remove_friend', { p_user_id: body.userId })
      return error ? json({ error: error.message }, 400) : json(data)
    }
    if (action === 'block') {
      const { data, error } = await sb.rpc('abyss_block_user', { p_user_id: body.userId })
      return error ? json({ error: error.message }, 400) : json(data)
    }
    return json({ error: `Unsupported action: ${action}` }, 400)
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500)
  }
})
