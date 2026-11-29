-- ====================================================================
-- MIGRATION 131: INVENTORY PORTAL PAGES
-- What the store's pages record: uniform sizes and GST, supplier contacts and terms, GST and asset lines on purchase
-- orders, why something was requested and the order raised for it, the supplier's invoice and rejected goods on a
-- receipt, asset model, cost and warranty, parent orders marked ready, and returns and exchanges at the school store.
-- Existing rows keep their meaning (GST 0 until set). Nothing is removed.
-- ====================================================================

ALTER TABLE public.inv_items
    ADD COLUMN IF NOT EXISTS size     VARCHAR(10) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS sold_for VARCHAR(30) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS gst_pct  INTEGER     NOT NULL DEFAULT 0 CHECK (gst_pct BETWEEN 0 AND 40);

CREATE SEQUENCE IF NOT EXISTS public.inv_supplier_seq START 1;
ALTER TABLE public.inv_suppliers
    ADD COLUMN IF NOT EXISTS code           VARCHAR(12) NOT NULL DEFAULT ('SP-' || lpad(nextval('public.inv_supplier_seq')::text, 2, '0')),
    ADD COLUMN IF NOT EXISTS contact_person VARCHAR(80) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS payment_terms  VARCHAR(20) NOT NULL DEFAULT '30 days';

ALTER TABLE public.inv_po_lines
    ADD COLUMN IF NOT EXISTS gst_pct  INTEGER NOT NULL DEFAULT 0 CHECK (gst_pct BETWEEN 0 AND 40),
    ADD COLUMN IF NOT EXISTS is_asset BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.inv_requests
    ADD COLUMN IF NOT EXISTS reason VARCHAR(160) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS po_id  UUID REFERENCES public.inv_pos(id) ON DELETE SET NULL;

ALTER TABLE public.inv_grns
    ADD COLUMN IF NOT EXISTS invoice_no VARCHAR(30)  NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS notes      VARCHAR(300) NOT NULL DEFAULT '';

-- a receipt line can be goods that were all sent back, so it may accept nothing as long as something was rejected
ALTER TABLE public.inv_grn_lines
    ADD COLUMN IF NOT EXISTS rejected INTEGER NOT NULL DEFAULT 0 CHECK (rejected >= 0),
    ADD COLUMN IF NOT EXISTS gst_pct  INTEGER NOT NULL DEFAULT 0 CHECK (gst_pct BETWEEN 0 AND 40);
ALTER TABLE public.inv_grn_lines DROP CONSTRAINT IF EXISTS inv_grn_lines_qty_check;
ALTER TABLE public.inv_grn_lines ADD CONSTRAINT inv_grn_lines_qty_check CHECK (qty >= 0 AND qty + rejected > 0);

ALTER TABLE public.inv_assets
    ADD COLUMN IF NOT EXISTS model          VARCHAR(80) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS cost           INTEGER CHECK (cost >= 0),
    ADD COLUMN IF NOT EXISTS warranty_until DATE,
    ADD COLUMN IF NOT EXISTS grn_id         UUID REFERENCES public.inv_grns(id) ON DELETE SET NULL;

ALTER TABLE public.store_bills ADD COLUMN IF NOT EXISTS ready_on DATE;

CREATE SEQUENCE IF NOT EXISTS public.store_order_seq START 1;
ALTER TABLE public.parent_store_orders
    ADD COLUMN IF NOT EXISTS code VARCHAR(12) NOT NULL DEFAULT ('SO-' || lpad(nextval('public.store_order_seq')::text, 4, '0'));

CREATE SEQUENCE IF NOT EXISTS public.store_return_seq START 1;
CREATE TABLE IF NOT EXISTS public.store_returns (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    code           VARCHAR(12) NOT NULL DEFAULT ('SR-' || lpad(nextval('public.store_return_seq')::text, 4, '0')),
    bill_id        UUID NOT NULL REFERENCES public.store_bills(id) ON DELETE CASCADE,
    item_id        UUID NOT NULL REFERENCES public.inv_items(id) ON DELETE CASCADE,
    qty            INTEGER NOT NULL CHECK (qty > 0),
    rtype          VARCHAR(8) NOT NULL CHECK (rtype IN ('Refund', 'Exchange')),
    new_item_id    UUID REFERENCES public.inv_items(id) ON DELETE SET NULL,
    refund         INTEGER NOT NULL DEFAULT 0 CHECK (refund >= 0),
    reason         VARCHAR(160) NOT NULL DEFAULT '',
    returned_on    DATE NOT NULL DEFAULT CURRENT_DATE,
    created_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_store_returns_school ON public.store_returns (institution_id, returned_on DESC);
CREATE INDEX IF NOT EXISTS idx_store_returns_bill ON public.store_returns (bill_id);
ALTER TABLE public.store_returns ENABLE ROW LEVEL SECURITY;

-- ── assets: when and from whom they came, and every move ──
ALTER TABLE public.inv_assets
    ADD COLUMN IF NOT EXISTS purchased_on DATE,
    ADD COLUMN IF NOT EXISTS supplier_id  UUID REFERENCES public.inv_suppliers(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS public.inv_asset_moves (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    asset_id       UUID NOT NULL REFERENCES public.inv_assets(id) ON DELETE CASCADE,
    moved_on       DATE NOT NULL DEFAULT CURRENT_DATE,
    from_place     VARCHAR(220) NOT NULL DEFAULT '',
    to_place       VARCHAR(220) NOT NULL DEFAULT '',
    by_name        VARCHAR(120) NOT NULL DEFAULT '',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_inv_asset_moves_school ON public.inv_asset_moves (institution_id, moved_on DESC);
ALTER TABLE public.inv_asset_moves ENABLE ROW LEVEL SECURITY;

-- ── maintenance: a repair's ticket number, priority, who raised it and its cost; when a service was last done ──
CREATE SEQUENCE IF NOT EXISTS public.inv_repair_seq START 1;
ALTER TABLE public.inv_maintenance
    ADD COLUMN IF NOT EXISTS code      VARCHAR(12)  NOT NULL DEFAULT ('TK-' || lpad(nextval('public.inv_repair_seq')::text, 4, '0')),
    ADD COLUMN IF NOT EXISTS priority  VARCHAR(8)   NOT NULL DEFAULT 'Normal' CHECK (priority IN ('Urgent', 'Normal')),
    ADD COLUMN IF NOT EXISTS raised_by VARCHAR(120) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS raised_on DATE         NOT NULL DEFAULT CURRENT_DATE,
    ADD COLUMN IF NOT EXISTS asset_id  UUID REFERENCES public.inv_assets(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS cost      INTEGER CHECK (cost >= 0),
    ADD COLUMN IF NOT EXISTS last_done DATE;

-- ── annual maintenance contracts ──
CREATE SEQUENCE IF NOT EXISTS public.inv_contract_seq START 1;
CREATE TABLE IF NOT EXISTS public.inv_contracts (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    code           VARCHAR(12) NOT NULL DEFAULT ('AMC-' || lpad(nextval('public.inv_contract_seq')::text, 2, '0')),
    vendor         VARCHAR(120) NOT NULL,
    covers         VARCHAR(200) NOT NULL,
    starts_on      DATE NOT NULL,
    ends_on        DATE NOT NULL CHECK (ends_on >= starts_on),
    value          INTEGER NOT NULL CHECK (value >= 0),
    renewed        BOOLEAN NOT NULL DEFAULT FALSE,
    created_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_inv_contracts_school ON public.inv_contracts (institution_id, ends_on);
ALTER TABLE public.inv_contracts ENABLE ROW LEVEL SECURITY;
