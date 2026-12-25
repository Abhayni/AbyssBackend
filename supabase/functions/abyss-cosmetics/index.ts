import { corsHeaders, json, userClient } from '../_shared/supabase.ts'

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  try {
    const sb = userClient(req)
    const { data: authData, error: authErr } = await sb.auth.getUser()
    if (authErr || !authData.user) return json({ error: 'Unauthorized' }, 401)

    const body = await req.json().catch(() => ({}))
    const action = String(body.action ?? '')

    if (action === 'buy') {
      const { data, error } = await sb.rpc('abyss_buy_cosmetic', {
        p_cosmetic_id: body.cosmeticId,
        p_idempotency_key: body.idempotencyKey ?? null,
      })
      return error ? json({ error: error.message }, 400) : json(data)
    }
    if (action === 'gift') {
      const { data, error } = await sb.rpc('abyss_gift_cosmetic', {
        p_recipient_id: body.recipientId,
        p_cosmetic_id: body.cosmeticId,
        p_message: body.message ?? '',
        p_idempotency_key: body.idempotencyKey ?? null,
      })
      return error ? json({ error: error.message }, 400) : json(data)
    }
    if (action === 'equip') {
      const { data, error } = await sb.rpc('abyss_equip_cosmetic', {
        p_slot: body.slot,
        p_cosmetic_id: body.cosmeticId ?? null,
      })
      return error ? json({ error: error.message }, 400) : json(data)
    }
    return json({ error: `Unsupported action: ${action}` }, 400)
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500)
  }
})
