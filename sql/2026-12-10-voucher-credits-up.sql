-- =====================================================================
-- Oasis Lounge — darčekové poukazy na tréningy: vstupy sa po uplatnení naozaj pripíšu
-- Spustiť v Supabase → SQL Editor PRED nasadením kódu (poradie nie je kritické,
-- stará aj nová verzia aplikácie fungujú s oboma verziami funkcie).
--
-- Prečo:
--   a) Produkt „Transformer pilates vianočný balíček“ (63 €) mal v admine nastavených
--      0 vstupov — 3 vstupy boli len v popise. Predané poukazy preto niesli 0 vstupov.
--   b) Funkcia redeem_voucher pripisovala vstupy len do profiles.credits. Od zavedenia
--      dávok (credit_batches) však rezervácie, prehľad klienta aj zoznam v admine čítajú
--      dávky — vstupy z poukazu by sa teda nezobrazili a nedali by sa použiť.
--
-- Čo robí:
--   1. nová redeem_voucher: vytvorí dávku v credit_batches, zamkne poukaz proti dvojitému
--      uplatneniu, odmietne Beauty poukaz a poukaz s 0 vstupmi (neznehodnotí ho)
--   2. produktu „Transformer pilates vianočný balíček“ nastaví 3 vstupy
--   3. dvom už predaným, zatiaľ neuplatneným poukazom tohto produktu nastaví 3 vstupy
--      (kódy sa tu zámerne neuvádzajú — kým nie sú uplatnené, fungujú ako hotovosť)
--
-- Čo NEROBÍ: nikomu vstupy nepripisuje — klient ich získa uplatnením kódu v profile.
-- Dá sa spustiť opakovane. Vrátenie: 2026-12-10-voucher-credits-down.sql
-- =====================================================================

BEGIN;

-- 1. Uplatnenie poukazu ------------------------------------------------
CREATE OR REPLACE FUNCTION public.redeem_voucher(code_input text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_user_id         uuid := auth.uid();
    v_voucher_id      uuid;
    v_credit_amount   integer;
    v_status          text;
    v_category        text;
    v_product_credits integer;
BEGIN
    IF v_user_id IS NULL THEN
        RETURN json_build_object('success', false, 'message', 'Musíte byť prihlásený.');
    END IF;

    -- Kód sa hľadá aj bez ohľadu na veľkosť písmen a medzery okolo. Riadok sa zamkne,
    -- aby dve súbežné požiadavky nepripísali ten istý poukaz dvakrát.
    SELECT v.id, v.credit_amount, v.status, p.category, p.credit_amount
      INTO v_voucher_id, v_credit_amount, v_status, v_category, v_product_credits
      FROM public.vouchers v
      LEFT JOIN public.voucher_products p ON p.id = v.product_id
     WHERE v.code = code_input
        OR v.code = upper(btrim(code_input))
     ORDER BY (v.code = code_input) DESC
     LIMIT 1
       FOR UPDATE OF v;

    IF v_voucher_id IS NULL THEN
        RETURN json_build_object('success', false, 'message', 'Nesprávny kód voucheru.');
    END IF;

    IF v_status <> 'active' THEN
        RETURN json_build_object('success', false, 'message', 'Tento voucher už bol použitý alebo expiroval.');
    END IF;

    IF v_category = 'Beauty' THEN
        RETURN json_build_object('success', false, 'message', 'Tento voucher je na Beauty služby. Uplatnite ho prosím priamo na recepcii.');
    END IF;

    -- Poukaz predaný v čase, keď mal produkt nastavených 0 vstupov: použije sa
    -- aktuálna hodnota produktu.
    IF COALESCE(v_credit_amount, 0) <= 0 THEN
        v_credit_amount := COALESCE(v_product_credits, 0);
    END IF;

    -- Stále 0 → poukaz ostáva aktívny, nech ho recepcia vie doriešiť.
    IF v_credit_amount <= 0 THEN
        RETURN json_build_object('success', false, 'message', 'Tento poukaz nemá nastavený počet vstupov. Kontaktujte prosím recepciu.');
    END IF;

    UPDATE public.vouchers
       SET status = 'redeemed',
           credit_amount = v_credit_amount
     WHERE id = v_voucher_id;

    INSERT INTO public.voucher_redemptions (voucher_id, redeemed_by)
    VALUES (v_voucher_id, v_user_id);

    -- Zdroj pravdy pre rezervácie aj prehľady. Bez dátumu = vstupy z poukazu neexpirujú.
    INSERT INTO public.credit_batches (user_id, amount, remaining_amount, expires_at)
    VALUES (v_user_id, v_credit_amount, v_credit_amount, NULL);

    -- Súhrn v profile (cache).
    UPDATE public.profiles
       SET credits = COALESCE(credits, 0) + v_credit_amount
     WHERE id = v_user_id;

    RETURN json_build_object(
        'success', true,
        'message', 'Voucher úspešne uplatnený! Pripísané vstupy: ' || v_credit_amount || '.',
        'credits_added', v_credit_amount
    );
END
$$;

-- 2. Produkt: 3 vstupy boli len v popise --------------------------------
UPDATE public.voucher_products
   SET credit_amount = 3
 WHERE id = 'd58f9ac9-c79d-456a-a399-79a7637aeb75'
   AND category = 'Training'
   AND credit_amount = 0;

-- 3. Už predané poukazy tohto produktu, ktoré ešte nikto neuplatnil -----
UPDATE public.vouchers
   SET credit_amount = 3
 WHERE product_id = 'd58f9ac9-c79d-456a-a399-79a7637aeb75'
   AND status = 'active'
   AND credit_amount = 0;

COMMIT;

-- Kontrola (len číta): produkt má mať 3 vstupy, oba poukazy 3 vstupy a stav active.
SELECT 'produkt' AS co, title AS nazov, credit_amount AS vstupy, NULL AS stav
  FROM public.voucher_products
 WHERE id = 'd58f9ac9-c79d-456a-a399-79a7637aeb75'
UNION ALL
SELECT 'poukaz', code, credit_amount, status
  FROM public.vouchers
 WHERE product_id = 'd58f9ac9-c79d-456a-a399-79a7637aeb75';
