-- Whether the admission desk may collect the admission fee. The accounts office always can.
ALTER TABLE public.adm_fee_settings
    ADD COLUMN IF NOT EXISTS desk_collects BOOLEAN NOT NULL DEFAULT TRUE;

-- An interview panel can serve several classes and have many members.
ALTER TABLE public.adm_panels
    ALTER COLUMN for_classes TYPE VARCHAR(300),
    ALTER COLUMN members TYPE VARCHAR(1000);
