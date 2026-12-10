'use server'

import { headers } from 'next/headers'
import Stripe from 'stripe'
import { redirect } from 'next/navigation'
import { createClient } from '@/utils/supabase/server'
import { PackageId } from '@/lib/constants/creditPackages'
import { voucherValueLabel } from '@/utils/voucher-label'

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
    apiVersion: '2024-12-18.acacia' as any,
})

export async function createCheckoutSession(
    packageId: string, // Ensure this matches DB ID now
    couponCode?: string, // Optional discount code
    companyName?: string,
    companyIco?: string,
    companyDic?: string,
    companyIcDph?: string
) {
    const supabase = await createClient()
    try {
        const { data: { user } } = await supabase.auth.getUser()

        if (!user) {
            redirect('/login')
        }

        // Fetch role
        const { data: profile } = await supabase
            .from('profiles')
            .select('role')
            .eq('id', user.id)
            .single()

        // FETCH PACKAGE FROM DB
        const { data: creditPackage, error: packageError } = await supabase
            .from('credit_packages')
            .select('*')
            .eq('id', packageId)
            .single();

        if (packageError || !creditPackage) {
            console.error('Package fetch error:', packageError);
            throw new Error('Invalid package selected or package not found.');
        }

        if (!creditPackage.is_active) {
            throw new Error('This package is no longer available.');
        }

        let finalPrice = creditPackage.price;
        let appliedCouponId = null;
        let isUniversalCoupon = false;
        let discountAmount = 0;

        // Validating and applying coupon
        if (couponCode) {
            const cleanCode = couponCode.trim().toUpperCase();
            const { data: coupon, error: couponError } = await supabase
                .from('discount_coupons')
                .select('*')
                .eq('code', cleanCode)
                .single();

            let isValid = false;

            if (!couponError && coupon && coupon.active) {
                if (coupon.target_user_id === null) {
                    // Universal coupon logic
                    const now = new Date();
                    const isStarted = !coupon.valid_from || new Date(coupon.valid_from) <= now;
                    const isNotExpired = !coupon.valid_until || new Date(coupon.valid_until) >= now;

                    if (isStarted && isNotExpired) {
                        isValid = true;
                    }
                } else {
                    // Personal coupon logic
                    if (!coupon.used && coupon.target_user_id === user.id) {
                        isValid = true;
                    }
                }
            }

            if (isValid && coupon) {
                if (coupon.discount_type === 'percentage') {
                    discountAmount = finalPrice * (coupon.discount_value / 100);
                    finalPrice = finalPrice - discountAmount;
                } else if (coupon.discount_type === 'fixed') {
                    discountAmount = coupon.discount_value;
                    finalPrice = finalPrice - discountAmount;
                }

                if (finalPrice < 0) {
                    discountAmount = creditPackage.price;
                    finalPrice = 0;
                }
                appliedCouponId = coupon.id;
                isUniversalCoupon = coupon.target_user_id === null;
            } else {
                return { error: 'Neplatný alebo už použitý kupón.' };
            }
        }

        // Price is stored in Euros in DB (e.g. 27.00)
        // Stripe expects cents for 'unit_amount'
        const amount = Math.round(finalPrice * 100);

        if (isNaN(amount) || amount < 0) {
            throw new Error('Invalid price calculated from package.')
        }

        const origin = (await headers()).get('origin') || process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3001'

        // Ak je cena po zľave 0 (100% zľava), nevyžadujeme Stripe Checkout.
        // Priamo pripíšeme kredity a označíme kupón ako použitý
        if (amount === 0) {
            // Update coupon usage
            if (isUniversalCoupon) {
                // RPC is cleaner but we can just do raw lookup or let webhook handle. Here we must do client logic since it's immediate.
                // We'll increment usage_count. Currently, RLS might not let user increment usage_count easily so we use an RPC, 
                // but since we updated RLS FOR UPDATE using (target_user_id IS NULL), we can fetch and increment.
                // Note: RLS might restrict it if we don't have atomic update. For now, since user can UPDATE:
                const { data: currentCoupon } = await supabase.from('discount_coupons').select('usage_count').eq('id', appliedCouponId).single();
                await supabase
                    .from('discount_coupons')
                    .update({ usage_count: (currentCoupon?.usage_count || 0) + 1 })
                    .eq('id', appliedCouponId);

                // Zaznamenať použitie kupónu pre tohto používateľa, aby ho nemohol použiť znova
                await supabase
                    .from('coupon_usages')
                    .insert({ coupon_id: appliedCouponId, user_id: user.id });
            } else {
                await supabase
                    .from('discount_coupons')
                    .update({ used: true, used_at: new Date().toISOString() })
                    .eq('id', appliedCouponId);
            }

            // Log purchase
            await supabase
                .from('purchases')
                .insert({
                    user_id: user.id,
                    package_id: packageId,
                    amount: 0,
                    status: 'completed',
                    stripe_session_id: 'free_coupon_' + appliedCouponId,
                });

            // Revalidate necessary paths could be done here, 
            // but the success URL reload in dashboard handles it.
            return { url: `${origin}/dashboard/credit?success=true` };
        }

        const session = await stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            line_items: [
                {
                    price_data: {
                        currency: 'eur',
                        product_data: {
                            name: creditPackage.title,
                            description: creditPackage.description || `Kreditný balík: ${creditPackage.credits} kreditov`,
                        },
                        unit_amount: amount,
                    },
                    quantity: 1,
                },
            ],
            mode: 'payment',
            success_url: `${origin}/dashboard/credit?success=true`,
            cancel_url: `${origin}/dashboard/credit?canceled=true`,
            customer_email: user.email,
            metadata: {
                userId: user.id,
                userEmail: user.email || '',
                packageId: packageId,
                packageName: creditPackage.title,
                credits: creditPackage.credits, // Add this for webhook convenience
                bonus: creditPackage.bonus_credits || 0,
                service_type: 'Tréning', // Packages are currently all Pilates classes
                ...(appliedCouponId && { appliedCouponId }), // Poslanie ID pre webhook
                ...(discountAmount > 0 && { discountAmount: discountAmount.toString() }), // Poslanie výšky zľavy pre faktúru
                ...(companyName && { company_name: companyName }),
                ...(companyIco && { company_ico: companyIco }),
                ...(companyDic && { company_dic: companyDic }),
                ...(companyIcDph && { company_ic_dph: companyIcDph })
            }
        })

        if (session.url) {
            return { url: session.url };
        }

    } catch (error: any) {
        console.error('Stripe Checkout Error:', error);
        return { error: error.message || 'Unknown error occurred in checkout session creation' };
    }
}

export async function createVoucherCheckoutSession(
    productId: string,
    price: number, // in EUR
    credits: number,
    recipientEmail: string,
    senderName: string,
    message: string,
    billingData?: {
        billing_name?: string;
        billing_street?: string;
        billing_city?: string;
        billing_zip?: string;
        billing_country?: string;
        customer_email?: string;
        full_name?: string;
        company_name?: string;
        company_ico?: string;
        company_dic?: string;
        company_ic_dph?: string;
    },
    redirectUrls?: {
        success: string;
        cancel: string;
    },
    category?: string,
    productTitle?: string
) {
    const supabase = await createClient()
    try {
        const { data: { user } } = await supabase.auth.getUser()

        // Allow guest checkout (user can be null)

        const origin = (await headers()).get('origin') || process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3001'

        // Determine customer email: Logged in user's email OR billing email provided in form (need to pass this!)
        // Prioritize explicit customer_email from form for guests
        const customerEmail = billingData?.customer_email || user?.email;

        // Prepare Metadata
        // We put billing info into metadata so webhook can read it
        const metadata: any = {
            userId: user?.id || 'guest', // Mark as guest if no user
            userEmail: user?.email || '',
            type: 'voucher',
            productId: productId,
            creditAmount: credits,
            recipientEmail: recipientEmail,
            senderName: senderName,
            message: message,
            isGuest: user ? 'false' : 'true',
            service_type: category || 'Darčekový poukaz'
        };

        // Add billing fields to metadata if present
        if (billingData) {
            metadata.billing_name = billingData.billing_name || billingData.full_name || '';
            metadata.billing_street = billingData.billing_street || '';
            metadata.billing_city = billingData.billing_city || '';
            metadata.billing_zip = billingData.billing_zip || '';
            metadata.billing_country = billingData.billing_country || '';
            // We don't necessarily need customer_email in metadata if it's already on customer object, but safer to have it
            if (billingData.customer_email) metadata.customer_email = billingData.customer_email;

            if (billingData.company_name) metadata.company_name = billingData.company_name;
            if (billingData.company_ico) metadata.company_ico = billingData.company_ico;
            if (billingData.company_dic) metadata.company_dic = billingData.company_dic;
            if (billingData.company_ic_dph) metadata.company_ic_dph = billingData.company_ic_dph;
        }

        const session = await stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            line_items: [
                {
                    price_data: {
                        currency: 'eur',
                        product_data: {
                            name: `Darčekový poukaz – ${voucherValueLabel(Number(credits), productTitle)}`,
                            description: `Od: ${senderName}`,
                        },
                        unit_amount: Math.round(price * 100),
                    },
                    quantity: 1,
                },
            ],
            mode: 'payment',
            success_url: redirectUrls?.success || `${origin}/dashboard/gift-vouchers?success=true`,
            cancel_url: redirectUrls?.cancel || `${origin}/dashboard/gift-vouchers?canceled=true`,
            customer_email: customerEmail, // If null, Stripe asks for it
            metadata: metadata
        })

        if (session.url) {
            return { url: session.url };
        }

    } catch (error: any) {
        console.error('Stripe Voucher Checkout Error:', error);
        return { error: error.message || 'Unknown error occurred' };
    }
}
