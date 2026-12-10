-- ============================================================================
-- CINE ULTIMATE — SCHEMA SUPABASE (PAGAMENTOS PIX + INDICAÇÃO 50% + VIP/UPSELL)
-- Âncora de preço: R$ 100,00 | Com Indicação (50% OFF): R$ 50,00
-- Pode ser executado em banco novo ou banco já existente (idempotente).
-- ============================================================================

-- 1. Tabela de Pagamentos PIX (Mercado Pago) — Pendentes e Aprovados
create table if not exists public.pix_payments (
  id uuid primary key default gen_random_uuid(),
  mp_payment_id text unique not null,
  email text not null,              -- Gmail informado no modal do PIX (sempre em minúsculas)
  payer_name text not null,
  payer_phone text not null,
  plan_id text not null default 'plano_unico_100',
  amount numeric(10, 2) not null default 100.00,
  expected_amount numeric(10, 2) not null default 100.00,
  discount_percent integer not null default 0,
  referral_code_applied text,
  upsell_selected boolean not null default false,
  upsell_id text,
  upsell_amount numeric(10, 2) not null default 0.00,
  status text not null default 'pending' check (status in ('pending', 'approved', 'cancelled', 'rejected', 'expired')),
  qr_code text,
  qr_code_base64 text,
  ticket_url text,
  expires_at timestamptz,
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.pix_payments add column if not exists expected_amount numeric(10, 2) not null default 100.00;
alter table public.pix_payments add column if not exists discount_percent integer not null default 0;
alter table public.pix_payments add column if not exists referral_code_applied text;
alter table public.pix_payments add column if not exists upsell_selected boolean not null default false;
alter table public.pix_payments add column if not exists upsell_id text;
alter table public.pix_payments add column if not exists upsell_amount numeric(10, 2) not null default 0.00;

create index if not exists idx_pix_payments_email on public.pix_payments (lower(email));
create index if not exists idx_pix_payments_status on public.pix_payments (status);

-- 2. Tabela de Liberação de Acesso (Entitlements) vinculada ao mesmo Gmail
create table if not exists public.user_entitlements (
  email text primary key,           -- O mesmo Gmail usado no pagamento e no cadastro do app
  user_id uuid references auth.users(id) on delete set null,
  payer_name text,
  payer_phone text,
  plan_id text not null default 'plano_unico_100',
  amount numeric(10, 2) not null default 100.00,
  status text not null default 'pending' check (status in ('pending', 'active', 'revoked')),
  last_mp_payment_id text,
  referral_code text,
  referred_by_code text,
  referred_by_email text,
  referral_uses_count integer not null default 0,
  discount_percent integer not null default 0,
  vip_unlocked boolean not null default false,
  upsell_unlocked boolean not null default false,
  device_hash text,
  activated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.user_entitlements add column if not exists referral_code text;
alter table public.user_entitlements add column if not exists referred_by_code text;
alter table public.user_entitlements add column if not exists referred_by_email text;
alter table public.user_entitlements add column if not exists referral_uses_count integer not null default 0;
alter table public.user_entitlements add column if not exists discount_percent integer not null default 0;
alter table public.user_entitlements add column if not exists vip_unlocked boolean not null default false;
alter table public.user_entitlements add column if not exists upsell_unlocked boolean not null default false;
alter table public.user_entitlements add column if not exists device_hash text;

create unique index if not exists idx_user_entitlements_referral_code
  on public.user_entitlements (upper(referral_code))
  where referral_code is not null;

create index if not exists idx_user_entitlements_device_hash
  on public.user_entitlements (device_hash)
  where device_hash is not null;

-- 3. Tabela de Auditoria & Anti-Burla de Indicações (1 código resgatado por aparelho e por conta)
create table if not exists public.referral_redemptions (
  id uuid primary key default gen_random_uuid(),
  code_used text not null,
  referrer_email text not null,
  referred_email text unique not null,
  referred_device_hash text unique,
  source text not null default 'app',
  created_at timestamptz not null default now()
);

create index if not exists idx_referral_redemptions_referrer on public.referral_redemptions (lower(referrer_email));
create index if not exists idx_referral_redemptions_code on public.referral_redemptions (upper(code_used));

-- 4. Ativar Row Level Security (Privacidade absoluta: nenhum usuário vê dados de outro)
alter table public.pix_payments enable row level security;
alter table public.user_entitlements enable row level security;
alter table public.referral_redemptions enable row level security;

drop policy if exists "Usuarios veem apenas seus proprios pagamentos" on public.pix_payments;
create policy "Usuarios veem apenas seus proprios pagamentos"
  on public.pix_payments
  for select
  to authenticated
  using (lower(email) = lower(auth.jwt() ->> 'email'));

drop policy if exists "Usuarios veem apenas seu proprio acesso" on public.user_entitlements;
create policy "Usuarios veem apenas seu proprio acesso"
  on public.user_entitlements
  for select
  to authenticated
  using (
    user_id = auth.uid()
    or lower(email) = lower(auth.jwt() ->> 'email')
  );

drop policy if exists "Usuarios veem apenas suas proprias indicacoes" on public.referral_redemptions;
create policy "Usuarios veem apenas suas proprias indicacoes"
  on public.referral_redemptions
  for select
  to authenticated
  using (
    lower(referrer_email) = lower(auth.jwt() ->> 'email')
    or lower(referred_email) = lower(auth.jwt() ->> 'email')
  );

-- 5. RPC para liberar automaticamente recursos VIP (Temas, Fundos, Avatares) via MemberAccess
create or replace function public.get_my_member_access()
returns table (tier text, entitlements text[])
language sql
security definer
set search_path = public
as $$
  select
    case when coalesce(e.vip_unlocked, false) then 'SUPPORTER_PLUS' else null end as tier,
    case when coalesce(e.vip_unlocked, false) then array[
      'GOLD_THEME',
      'JADE_THEME',
      'ROSE_GOLD_THEME',
      'ARCTIC_BLUE_THEME',
      'GRAPHITE_THEME',
      'PROFILE_BACKGROUNDS',
      'PROFILE_AVATARS'
    ]::text[]
    else array[]::text[] end as entitlements
  from public.user_entitlements e
  where (e.user_id = auth.uid() or lower(e.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
    and coalesce(e.vip_unlocked, false) = true
  limit 1;
$$;

-- 6. Trigger para vincular automaticamente a conta criada no app ao pagamento/entitlement do mesmo Gmail
create or replace function public.link_user_to_paid_entitlement()
returns trigger
language plpgsql
security definer
as $$
begin
  update public.user_entitlements
  set user_id = new.id,
      updated_at = now()
  where lower(email) = lower(new.email);
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_link_entitlement on auth.users;
create trigger on_auth_user_created_link_entitlement
  after insert on auth.users
  for each row execute procedure public.link_user_to_paid_entitlement();

-- 7. Conceder permissões para os papéis da API Supabase
grant usage on schema public to postgres, anon, authenticated, service_role;
grant all on all tables in schema public to postgres, anon, authenticated, service_role;
grant all on all sequences in schema public to postgres, anon, authenticated, service_role;
grant all on all routines in schema public to postgres, anon, authenticated, service_role;

alter default privileges in schema public grant all on tables to postgres, anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to postgres, anon, authenticated, service_role;
alter default privileges in schema public grant all on routines to postgres, anon, authenticated, service_role;
