-- =====================================================================
-- Vrátenie 2026-12-10-voucher-credits-up.sql
--
-- Vráti funkciu redeem_voucher do podoby z exportu schémy (03/2026): vstupy pripisuje
-- len do profiles.credits, bez dávky v credit_batches. Po vrátení teda poukazy na
-- tréningy opäť nepridajú použiteľné vstupy.
--
-- Počty vstupov nastavené pri produkte a pri predaných poukazoch NEVRACIA na 0 —
-- 3 vstupy sú správna hodnota. Dávky vytvorené medzitým uplatnenými poukazmi ostávajú.
-- =====================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.redeem_voucher(code_input text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
declare
  v_voucher_id uuid;
  v_credit_amount int;
  v_status text;
  v_user_id uuid;
begin
  v_user_id := auth.uid();

  select id, credit_amount, status
  into v_voucher_id, v_credit_amount, v_status
  from public.vouchers
  where code = code_input;

  if v_voucher_id is null then
    return json_build_object('success', false, 'message', 'Nesprávny kód voucheru.');
  end if;

  if v_status <> 'active' then
    return json_build_object('success', false, 'message', 'Tento voucher už bol použitý alebo expiroval.');
  end if;

  update public.vouchers
  set status = 'redeemed'
  where id = v_voucher_id;

  insert into public.voucher_redemptions (voucher_id, redeemed_by)
  values (v_voucher_id, v_user_id);

  update public.profiles
  set credits = coalesce(credits, 0) + v_credit_amount
  where id = v_user_id;

  return json_build_object('success', true, 'message', 'Voucher úspešne uplatnený! Kredity boli pripísané.', 'credits_added', v_credit_amount);
end;
$$;

COMMIT;
