begin;
set local search_path = '';

-- Phase A (The Gate v2): allow grounded conversational reply inside cinema_save_chat_recommendation
-- while keeping the exact 2-argument signature (zero overload ambiguity, backwards compatible).

create or replace function public.cinema_save_chat_recommendation(p_turn_id uuid, p_result jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  custom_reply text;
  stored_result jsonb;
begin
  if p_turn_id is null or p_result is null or not coalesce(homelab_private.can_use_chat(), false) then
    raise sqlstate '42501';
  end if;
  if jsonb_typeof(p_result) <> 'object' or jsonb_typeof(p_result->'items') is distinct from 'array'
     or jsonb_array_length(p_result->'items') > 5 or octet_length(p_result::text) > 22000 then
    raise sqlstate '22023';
  end if;

  custom_reply := nullif(left(trim(regexp_replace(coalesce(p_result->>'reply', ''), '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', '', 'g')), 1150), '');
  stored_result := p_result - 'reply';

  update public.chat_turns set
    cinema_recommendations = stored_result,
    reply = coalesce(
      custom_reply,
      case
        when jsonb_array_length(stored_result->'items') > 0 and stored_result->>'approximate' = 'true'
          then 'Estas opciones se acercan a lo que pediste según tu perfil y el catálogo de The Cinema.'
        when jsonb_array_length(stored_result->'items') > 0
          then 'Esto encontré en The Cinema.'
        when stored_result->>'status' = 'unknown_reference'
          then 'No pude identificar ese título de referencia. Prueba con su nombre completo o pídeme otro género.'
        else 'No encontré títulos nuevos con esos criterios. Prueba con una búsqueda más amplia.'
      end
    )
  where id = p_turn_id and user_id = account and reply is null;
  if not found then raise sqlstate '42501'; end if;
end;
$$;

revoke all on function public.cinema_save_chat_recommendation(uuid, jsonb)
  from public, anon, authenticated, service_role;

grant execute on function public.cinema_save_chat_recommendation(uuid, jsonb)
  to authenticated;

commit;
