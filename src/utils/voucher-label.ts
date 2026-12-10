// Texts for gift vouchers (e-mails, invoice, PDF, Stripe checkout).
// A Beauty voucher carries no entries, so "0 vstupov" must never be printed — the
// product title is shown instead.

export function entriesLabel(count: number): string {
    if (count === 1) return '1 vstup';
    if (count >= 2 && count <= 4) return `${count} vstupy`;
    return `${count} vstupov`;
}

/** "3 vstupy" for training vouchers, the product title for everything else. */
export function voucherValueLabel(credits: number, title?: string | null): string {
    if (Number.isFinite(credits) && credits > 0) return entriesLabel(credits);
    return (title || '').trim() || 'Darčekový poukaz';
}

export function escapeHtml(value: unknown): string {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
