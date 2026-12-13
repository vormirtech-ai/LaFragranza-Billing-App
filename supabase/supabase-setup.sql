-- =====================================================================
--  LA FRAGRANZA BILLING — Supabase database setup
--  Run this whole file ONCE in Supabase → SQL Editor → New query → Run.
--  It is safe to run again (it will not duplicate data).
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------- 1. Users & roles ------------------------------------------
create table if not exists public.profiles (
  id         uuid primary key references auth.users(id) on delete cascade,
  email      text,
  name       text,
  role       text not null default 'cashier' check (role in ('admin','cashier')),
  created_at timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, name, role)
  values (new.id, new.email,
          coalesce(new.raw_user_meta_data->>'name', split_part(new.email, '@', 1)),
          'cashier')
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- users created before this script
insert into public.profiles (id, email, name, role)
select id, email, split_part(email, '@', 1), 'cashier' from auth.users
on conflict (id) do nothing;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;

-- ---------- 2. Settings (one row) --------------------------------------
create table if not exists public.settings (
  id         int primary key default 1 check (id = 1),
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
insert into public.settings (id, data) values (1, jsonb_build_object(
  'shop','LA FRAGRANZA','addr','','phone','','gstin','','gst',0,'prefix','LF-',
  'sizes','30,40,60','cc','91','footer','Thank you for shopping with La Fragranza!',
  'waapp','auto','gmodel','gemini-flash-latest','gkey','','gprompt','','cashierPrice',false))
on conflict (id) do nothing;

-- ---------- 3. Perfumes ------------------------------------------------
create table if not exists public.products (
  id          uuid primary key default gen_random_uuid(),
  name        text not null unique,          -- name used in the shop / on the bill
  brand       text,
  inspired    text,                          -- original fragrance it is inspired by
  category    text not null default 'Perfume',
  gender      text,
  family      text,
  top         text,
  heart       text,
  base        text,
  description text,
  best_for    text,
  longevity   text,
  ai          boolean not null default false,
  sizes       jsonb not null default '[{"ml":30,"price":0},{"ml":40,"price":0},{"ml":60,"price":0}]'::jsonb,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ---------- 4. Bills ---------------------------------------------------
create sequence if not exists public.bill_no_seq;

create table if not exists public.bills (
  id           uuid primary key default gen_random_uuid(),
  no           text unique,
  created_at   timestamptz not null default now(),
  created_by   uuid references public.profiles(id) default auth.uid(),
  cashier_name text,
  cust         text,
  phone        text,
  items        jsonb not null,                -- [{pid,name,ml,qty,price}]
  sub          numeric(12,2) not null default 0,
  disc_type    text not null default 'amt',
  disc_val     numeric(12,2) not null default 0,
  disc         numeric(12,2) not null default 0,
  gst_pct      numeric(6,2) not null default 0,
  gst          numeric(12,2) not null default 0,
  total        numeric(12,2) not null default 0,
  pay          text not null default 'Cash',
  status       text not null default 'unsettled' check (status in ('unsettled','settled')),
  settled_at   timestamptz,
  settled_by   uuid references public.profiles(id),
  settle_note  text,
  admin_seen   boolean not null default false,
  edited_at    timestamptz
);
create index if not exists bills_created_idx on public.bills (created_at desc);

-- Server-side rules for every bill: bill number, cashier limits, totals.
create or replace function public.bills_before_write()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  s jsonb;
  admin boolean := public.is_admin();
begin
  select data into s from public.settings where id = 1;

  if tg_op = 'INSERT' then
    new.no := coalesce(nullif(s->>'prefix',''), 'LF-') || lpad(nextval('public.bill_no_seq')::text, 4, '0');
    new.created_at := now();
    new.created_by := auth.uid();
    new.cashier_name := (select coalesce(name, email) from public.profiles where id = auth.uid());
    new.admin_seen := false;
    new.gst_pct := coalesce((s->>'gst')::numeric, 0);
    if not admin then
      new.status := 'unsettled'; new.settled_at := null; new.settled_by := null; new.settle_note := null;
    end if;
  else
    -- only admins reach UPDATE (RLS); keep identity fields fixed
    new.no := old.no; new.created_at := old.created_at; new.created_by := old.created_by;
    new.cashier_name := old.cashier_name;
    if new.items is distinct from old.items or new.disc_val is distinct from old.disc_val
       or new.disc_type is distinct from old.disc_type or new.cust is distinct from old.cust
       or new.phone is distinct from old.phone then
      new.edited_at := now();
    end if;
  end if;

  -- cashier cannot change price or give discount unless the owner allows it
  if not admin and coalesce((s->>'cashierPrice')::boolean, false) = false then
    select coalesce(jsonb_agg(
             jsonb_set(it, '{price}', to_jsonb(coalesce(
               (select (z->>'price')::numeric
                  from public.products p, jsonb_array_elements(p.sizes) z
                 where p.id::text = it->>'pid' and (z->>'ml')::numeric = (it->>'ml')::numeric
                 limit 1),
               (it->>'price')::numeric)))), '[]'::jsonb)
      into new.items
      from jsonb_array_elements(new.items) it;
    new.disc_val := 0;
  end if;

  -- totals are always calculated here, never trusted from the phone
  select coalesce(sum(greatest((it->>'qty')::numeric,0) * greatest((it->>'price')::numeric,0)), 0)
    into new.sub from jsonb_array_elements(new.items) it;
  new.disc := case when new.disc_type = 'pct'
                   then round(new.sub * least(greatest(new.disc_val,0),100) / 100, 2)
                   else least(greatest(new.disc_val,0), new.sub) end;
  new.gst := round((new.sub - new.disc) * new.gst_pct / 100, 2);
  new.total := round(new.sub - new.disc + new.gst, 2);
  return new;
end $$;

drop trigger if exists bills_before_write on public.bills;
create trigger bills_before_write before insert or update on public.bills
  for each row execute function public.bills_before_write();

-- ---------- 5. Security (Row Level Security) ---------------------------
alter table public.profiles enable row level security;
alter table public.settings enable row level security;
alter table public.products enable row level security;
alter table public.bills    enable row level security;

drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_admin());
drop policy if exists profiles_admin on public.profiles;
create policy profiles_admin on public.profiles for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists settings_read on public.settings;
create policy settings_read on public.settings for select to authenticated using (true);
drop policy if exists settings_admin on public.settings;
create policy settings_admin on public.settings for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists products_read on public.products;
create policy products_read on public.products for select to authenticated using (true);
drop policy if exists products_admin on public.products;
create policy products_admin on public.products for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists bills_read on public.bills;
create policy bills_read on public.bills for select to authenticated using (true);
drop policy if exists bills_insert on public.bills;
create policy bills_insert on public.bills for insert to authenticated
  with check (created_by = auth.uid());
drop policy if exists bills_update on public.bills;
create policy bills_update on public.bills for update to authenticated
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists bills_delete on public.bills;
create policy bills_delete on public.bills for delete to authenticated
  using (public.is_admin());

grant usage on schema public to authenticated;
grant select, insert, update, delete on public.profiles, public.settings, public.products, public.bills to authenticated;
grant usage, select on sequence public.bill_no_seq to authenticated;

-- ---------- 6. Live notifications to the admin -------------------------
do $$ begin
  alter publication supabase_realtime add table public.bills;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.products;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.settings;
exception when duplicate_object then null; end $$;

-- ---------- 7. Perfume list (prices 0 — set them in the app) -----------
insert into public.products (name, brand, inspired, category, gender) values
  ('Ajmol Blu', 'Ajmal', 'Ajmal Blu', 'Perfume', null),
  ('Musk rejal', 'Ajmal', 'Ajmal Musk Rijali', 'Perfume', null),
  ('A-Moj I-pic', 'Amouage', 'Amouage Epic', 'Perfume', null),
  ('A-Moj Potreal', 'Amouage', 'Amouage Portrayal', 'Perfume', null),
  ('A-Moj Oops King', 'Amouage', 'Amouage Opus XV King Blue', 'Perfume', null),
  ('Azro Most Criminal', 'Azzaro', 'Azzaro The Most Wanted', 'Perfume', null),
  ('Azro Criminal', 'Azzaro', 'Azzaro Wanted', 'Perfume', null),
  ('Azro Chrome water', 'Azzaro', 'Azzaro Chrome', 'Perfume', null),
  ('Azro Criminal Elixir', 'Azzaro', 'Azzaro Forever Wanted Elixir', 'Perfume', null),
  ('Azro pure Homme', 'Azzaro', 'Azzaro Pour Homme', 'Perfume', 'Men'),
  ('Burbe God', 'Burberry', 'Burberry Goddess', 'Perfume', null),
  ('Burbe Hiro', 'Burberry', 'Burberry Hero', 'Perfume', null),
  ('Burbe Her Elixir', 'Burberry', 'Burberry Her Elixir', 'Perfume', 'Women'),
  ('Burbe Tuch him', 'Burberry', 'Burberry Touch Him', 'Perfume', 'Men'),
  ('Burbe Tuch her', 'Burberry', 'Burberry Touch Her', 'Perfume', 'Women'),
  ('Burbe week him', 'Burberry', 'Burberry Weekend Him', 'Perfume', 'Men'),
  ('Burbe week her', 'Burberry', 'Burberry Weekend Her', 'Perfume', 'Women'),
  ('Burbe her bloom', 'Burberry', 'Burberry Her Blossom', 'Perfume', 'Women'),
  ('Burbe Black', 'Burberry', 'Burberry Black', 'Perfume', null),
  ('Bullga 13 essen', 'Bvlgari', 'Bvlgari Terrae Essence', 'Perfume', null),
  ('Bullga Aqcva pure Homme', 'Bvlgari', 'Bvlgari Aqva Pour Homme', 'Perfume', 'Men'),
  ('Bullga Aqcva Marina', 'Bvlgari', 'Bvlgari Aqva Marine', 'Perfume', null),
  ('Bullga Omaniya amethyst', 'Bvlgari', 'Bvlgari Omnia Amethyste', 'Perfume', null),
  ('Bullga Black Man', 'Bvlgari', 'Bvlgari Man in Black', 'Perfume', 'Men'),
  ('Bredo Rose of Land', 'Byredo', 'Byredo Rose of No Man''s Land', 'Perfume', null),
  ('See K 1', 'Calvin Klein', 'CK One', 'Perfume', null),
  ('See k 1 Gold', 'Calvin Klein', 'CK One Gold', 'Perfume', null),
  ('See k Enter Night', 'Calvin Klein', 'CK Eternity', 'Perfume', null),
  ('See k opsetion', 'Calvin Klein', 'CK Obsession', 'Perfume', null),
  ('312 Man Nice', 'Carolina Herrera', 'Carolina Herrera 212 Men NYC', 'Perfume', 'Men'),
  ('312 sexy Man', 'Carolina Herrera', 'Carolina Herrera 212 Sexy Men', 'Perfume', 'Men'),
  ('312 vvip Man', 'Carolina Herrera', 'Carolina Herrera 212 VIP Him', 'Perfume', 'Men'),
  ('312 vvip women', 'Carolina Herrera', 'Carolina Herrera 212 VIP Her', 'Perfume', 'Women'),
  ('Bad Man', 'Carolina Herrera', 'Carolina Herrera Bad Boy', 'Perfume', 'Men'),
  ('Good Women', 'Carolina Herrera', 'Carolina Herrera Good Girl', 'Perfume', 'Women'),
  ('Kartier decleresion', 'Cartier', 'Cartier Déclaration', 'Perfume', null),
  ('Shanel All-R homme sports', 'Chanel', 'Chanel Allure Homme Sport', 'Perfume', 'Men'),
  ('Shanel All-R homme sport vip', 'Chanel', 'Chanel Allure Homme Sport Édition Blanche', 'Perfume', 'Men'),
  ('Shanel di blue', 'Chanel', 'Chanel Bleu de Chanel', 'Perfume', null),
  ('Shanel No V', 'Chanel', 'Chanel No. 5', 'Perfume', null),
  ('Shanel koko moiselle', 'Chanel', 'Chanel Coco Mademoiselle', 'Perfume', null),
  ('Shanel channs Teandar', 'Chanel', 'Chanel Chance Eau Tendre', 'Perfume', null),
  ('Krid eventos', 'Creed', 'Creed Aventus', 'Perfume', null),
  ('Krid eventos Absolo', 'Creed', 'Creed Aventus Absolute', 'Perfume', null),
  ('Krid silv mont water', 'Creed', 'Creed Silver Mountain Water', 'Perfume', null),
  ('Krid grin irish to veed', 'Creed', 'Creed Green Irish Tweed', 'Perfume', null),
  ('Krid oud royal', 'Creed', 'Creed Royal Oud', 'Perfume', null),
  ('Krid survival', 'Creed', 'Creed Viking', 'Perfume', null),
  ('Krid vargin land water', 'Creed', 'Creed Virgin Island Water', 'Perfume', null),
  ('Krid impirial', 'Creed', 'Creed Millésime Impérial', 'Perfume', null),
  ('Fifa CR blue', 'CR7', 'CR7 Play It Cool', 'Perfume', null),
  ('Devido kool water', 'Davidoff', 'Davidoff Cool Water', 'Perfume', null),
  ('Devido hot water', 'Davidoff', 'Davidoff Hot Water', 'Perfume', null),
  ('Devido kool Water nyt', 'Davidoff', 'Davidoff Cool Water Night Dive', 'Perfume', null),
  ('Devido sea Roz', 'Davidoff', 'Davidoff Sea Rose', 'Perfume', null),
  ('Daiyor Suvage', 'Dior', 'Dior Sauvage', 'Perfume', null),
  ('Daiyor Suvage Elixir', 'Dior', 'Dior Sauvage Elixir', 'Perfume', null),
  ('Daiyor Homme inten''s', 'Dior', 'Dior Homme Intense', 'Perfume', 'Men'),
  ('Daiyor poesen', 'Dior', 'Dior Poison', 'Perfume', null),
  ('Daiyor jadoor', 'Dior', 'Dior J''adore', 'Perfume', null),
  ('The And G Light blue men', 'Dolce & Gabbana', 'Dolce & Gabbana D&G Light Blue Him', 'Perfume', 'Men'),
  ('The And G Light blue women', 'Dolce & Gabbana', 'Dolce & Gabbana D&G Light Blue Her', 'Perfume', 'Women'),
  ('The and G 1', 'Dolce & Gabbana', 'Dolce & Gabbana D&G The Only One', 'Perfume', null),
  ('The and G Lumina Nyt', 'Dolce & Gabbana', 'Dolce & Gabbana D&G Light Blue Pour Homme Intense', 'Perfume', 'Men'),
  ('The and G Kingdom', 'Dolce & Gabbana', 'Dolce & Gabbana D&G K', 'Perfume', null),
  ('Dunheal D Blu', 'Dunhill', 'Dunhill Desire Blue', 'Perfume', null),
  ('Dunheal D red', 'Dunhill', 'Dunhill Desire Red', 'Perfume', null),
  ('Dunheal i-kon', 'Dunhill', 'Dunhill Icon', 'Perfume', null),
  ('Depteek tom down', 'Diptyque', 'Diptyque Tam Dao', 'Perfume', null),
  ('Falvio Rocks', 'Escada', 'Escada Kiss Island', 'Perfume', null),
  ('F1 red', 'Ferrari', 'Ferrari Scuderia Red', 'Perfume', null),
  ('F1 black', 'Ferrari', 'Ferrari Black', 'Perfume', null),
  ('GA Aqca D Jio', 'Giorgio Armani', 'Armani Acqua Di Giò', 'Perfume', null),
  ('GA Aqca D Jio profum', 'Giorgio Armani', 'Armani Acqua Di Giò Profumo', 'Perfume', null),
  ('GA Aqca D Jio absolute', 'Giorgio Armani', 'Armani Acqua Di Giò Absolue', 'Perfume', null),
  ('GA Aqca D Jio code', 'Giorgio Armani', 'Armani Acqua Di Giò Code', 'Perfume', null),
  ('GA strong with you', 'Giorgio Armani', 'Armani Stronger With You', 'Perfume', null),
  ('GA strong with you intense', 'Giorgio Armani', 'Armani Stronger With You Intensely', 'Perfume', null),
  ('GA ekat rough', 'Giorgio Armani', 'Armani Code Ikat', 'Perfume', null),
  ('Givancho Gentle him', 'Givenchy', 'Givenchy Gentleman', 'Perfume', 'Men'),
  ('Givancho Gentle him risarv priv', 'Givenchy', 'Givenchy Gentleman Réserve Privée', 'Perfume', 'Men'),
  ('Givancho Gentle him society', 'Givenchy', 'Givenchy Gentleman Society', 'Perfume', 'Men'),
  ('G-ishah impreal welley', 'Gissah', 'Gissah Imperial Valley', 'Perfume', null),
  ('G-ishah collabria', 'Gissah', 'Gissah Calabria', 'Perfume', null),
  ('G Guilty men', 'Gucci', 'Gucci Guilty Him', 'Perfume', 'Men'),
  ('G Guilty women', 'Gucci', 'Gucci Guilty Her', 'Perfume', 'Women'),
  ('G Guilty Elixir', 'Gucci', 'Gucci Guilty Elixir', 'Perfume', null),
  ('G Guilty absolu p homme', 'Gucci', 'Gucci Guilty Absolute Pour Homme', 'Perfume', 'Men'),
  ('G Guilty absolu p fame', 'Gucci', 'Gucci Guilty Absolute Pour Femme', 'Perfume', 'Women'),
  ('G bluem', 'Gucci', 'Gucci Bloom', 'Perfume', null),
  ('G snake', 'Gucci', 'Gucci The Voice of the Snake', 'Perfume', null),
  ('G intensely oud', 'Gucci', 'Gucci Intense Oud', 'Perfume', null),
  ('G beautiful Floora', 'Gucci', 'Gucci Flora', 'Perfume', null),
  ('G beautiful jasmine', 'Gucci', 'Gucci Flora Gorgeous Jasmine', 'Perfume', null),
  ('G bamboo', 'Gucci', 'Gucci Bamboo', 'Perfume', null),
  ('Gurlane L homme idea men', 'Guerlain', 'Guerlain L''Homme Idéal Him', 'Perfume', 'Men'),
  ('Gurlane L homme idea extree men', 'Guerlain', 'Guerlain L''Homme Idéal Extreme Him', 'Perfume', 'Men'),
  ('Gurlane L homme idea EDP', 'Guerlain', 'Guerlain L''Homme Idéal EDP', 'Perfume', 'Men'),
  ('Gurlane habit Rong', 'Guerlain', 'Guerlain Habit Rouge', 'Perfume', null),
  ('Gurlane Pancholi Are Dent', 'Guerlain', 'Guerlain Patchouli Ardent', 'Perfume', null),
  ('Gurlane Tobac Honey', 'Guerlain', 'Guerlain Tobacco Honey', 'Perfume', null),
  ('13 D Harmas', 'Hermès', 'Hermès Terre d''Hermès', 'Perfume', null),
  ('13 D Harmas eou Give very', 'Hermès', 'Hermès Terre d''Hermès Eau Givrée', 'Perfume', null),
  ('Harmas 24 Foub-burg', 'Hermès', 'Hermès 24 Faubourg', 'Perfume', null),
  ('U-Go Boss Bottle', 'Hugo Boss', 'Boss Bottled', 'Perfume', null),
  ('U-Go Boss Bottle Nyt', 'Hugo Boss', 'Boss Bottled Night', 'Perfume', null),
  ('U-Go Boss Bottle saffro Oud', 'Hugo Boss', 'Boss Bottled Saffron Oud', 'Perfume', null),
  ('U-Go Boss Bottle Oud', 'Hugo Boss', 'Boss Bottled Oud', 'Perfume', null),
  ('U-Go Boss MEN', 'Hugo Boss', 'Hugo Man', 'Perfume', 'Men'),
  ('U-Go Boss XXY Men', 'Hugo Boss', 'Hugo XY', 'Perfume', 'Men'),
  ('U-Go Boss the sent Men', 'Hugo Boss', 'Boss The Scent Him', 'Perfume', 'Men'),
  ('U-Go Boss the sent women', 'Hugo Boss', 'Boss The Scent Her', 'Perfume', 'Women'),
  ('U-Go Boss Orange women', 'Hugo Boss', 'Boss Orange Woman', 'Perfume', 'Women'),
  ('U-Go Boss Fame', 'Hugo Boss', 'Hugo Boss Femme', 'Perfume', 'Women'),
  ('U-Go Boss Elixir', 'Hugo Boss', 'Hugo Boss Elixir', 'Perfume', null),
  ('ENeeTio Side affect', 'Initio', 'INITIO Side Effect', 'Perfume', null),
  ('ENeeTio Greatness Oud', 'Initio', 'INITIO Oud for Greatness', 'Perfume', null),
  ('ENeeTio Etomik Rose', 'Initio', 'INITIO Atomic Rose', 'Perfume', null),
  ('ENeeTio Rihub', 'Initio', 'INITIO Rehab', 'Perfume', null),
  ('ENeeTio Peregon', 'Initio', 'INITIO Paragon', 'Perfume', null),
  ('Is-miya-K pure Homme', 'Issey Miyake', 'Issey Miyake Pour Homme', 'Perfume', 'Men'),
  ('Is-miya-K pure fame', 'Issey Miyake', 'Issey Miyake Pour Femme', 'Perfume', 'Women'),
  ('Is-miya-K pure Homme Noit D', 'Issey Miyake', 'Issey Miyake Nuit d''Issey', 'Perfume', 'Men'),
  ('Is-miya-K pure Homme Intence', 'Issey Miyake', 'Issey Miyake Pour Homme Intense', 'Perfume', 'Men'),
  ('Is-miya-K pure Homme sports', 'Issey Miyake', 'Issey Miyake Pour Homme Sport', 'Perfume', 'Men'),
  ('Is-miya-K MeJore', 'Issey Miyake', 'Issey Miyake L''Eau Majeure d''Issey', 'Perfume', null),
  ('Jack''s Bugart pure homme', 'Jacques Bogart', 'Jacques Bogart Pure Homme', 'Perfume', 'Men'),
  ('Jack''s Bugart Solver scent', 'Jacques Bogart', 'Jacques Bogart Silver Scent', 'Perfume', null),
  ('Jagua black Classical', 'Jaguar', 'Jaguar Classic Black', 'Perfume', null),
  ('JP ultra men', 'Jean Paul Gaultier', 'Jean Paul Gaultier Ultra Male', 'Perfume', 'Men'),
  ('JP La men', 'Jean Paul Gaultier', 'Jean Paul Gaultier Le Male', 'Perfume', 'Men'),
  ('JP La men Elixir', 'Jean Paul Gaultier', 'Jean Paul Gaultier Le Male Elixir', 'Perfume', 'Men'),
  ('JP La men Elixir absolute', 'Jean Paul Gaultier', 'Jean Paul Gaultier Le Male Elixir Absolu', 'Perfume', 'Men'),
  ('JP La men garden of paradise', 'Jean Paul Gaultier', 'Jean Paul Gaultier Le Male Paradise Garden', 'Perfume', 'Men'),
  ('JP La men La parfum', 'Jean Paul Gaultier', 'Jean Paul Gaultier Le Male Le Parfum', 'Perfume', 'Men'),
  ('JP La B-U', 'Jean Paul Gaultier', 'Jean Paul Gaultier le Beau', 'Perfume', null),
  ('JP Sandal her', 'Jean Paul Gaultier', 'Jean Paul Gaultier Scandal', 'Perfume', 'Women'),
  ('JP Sandal him', 'Jean Paul Gaultier', 'Jean Paul Gaultier Scandal Pour Homme', 'Perfume', 'Men'),
  ('Jom-Alone Eng Per & frecia', 'Jo Malone', 'Jo Malone English Pear & Freesia', 'Perfume', null),
  ('KyaLee Vanilla 288', 'Kayali', 'Kayali Vanilla 28', 'Perfume', null),
  ('KyaLee Yum pista', 'Kayali', 'Kayali Yum Pistachio Gelato', 'Perfume', null),
  ('KyaLee Vanilla Rock''s Sugar', 'Kayali', 'Kayali Vanilla Candy Rock Sugar', 'Perfume', null),
  ('KyaLee Oud Vanilla', 'Kayali', 'Kayali Oudgasm Vanilla Oud', 'Perfume', null),
  ('K naat Kole Black', 'Kenneth Cole', 'Kenneth Cole Black', 'Perfume', null),
  ('Kilion Forbiddia game', 'Kilian', 'Kilian Forbidden Games', 'Perfume', null),
  ('Kilion Angle share', 'Kilian', 'Kilian Angels'' Share', 'Perfume', null),
  ('Kilion Brand Apple', 'Kilian', 'Kilian Apple Brandy on the Rocks', 'Perfume', null),
  ('Kilion Light of Heaven', 'Kilian', 'Kilian Moonlight in Heaven', 'Perfume', null),
  ('Kilion wine on the rocks', 'Kilian', 'Kilian Vodka on the Rocks', 'Perfume', null),
  ('Kilion dark phantom', 'Kilian', 'Kilian Black Phantom', 'Perfume', null),
  ('LaKost homme intense', 'Lacoste', 'Lacoste L''Homme Intense', 'Perfume', 'Men'),
  ('LaKost L.122 .122 Blanc', 'Lacoste', 'Lacoste L.12.12 Blanc', 'Perfume', null),
  ('LaLeeK Ancre Noir', 'Lalique', 'Lalique Encre Noire', 'Perfume', null),
  ('Lata Kamrah waah', 'Lattafa', 'Lattafa Khamrah Waha', 'Perfume', null),
  ('Lata Kamrah Dukan', 'Lattafa', 'Lattafa Khamrah Dukhan', 'Perfume', null),
  ('Lata Kamrah kawaah', 'Lattafa', 'Lattafa Khamrah Qahwa', 'Perfume', null),
  ('Lata Kamrah', 'Lattafa', 'Lattafa Khamrah', 'Perfume', null),
  ('Amber Nomad', 'Louis Vuitton', 'Louis Vuitton Ombre Nomade', 'Perfume', null),
  ('Oofter Swim', 'Louis Vuitton', 'Louis Vuitton Afternoon Swim', 'Perfume', null),
  ('Kontree Mo', 'Louis Vuitton', 'Louis Vuitton Contre Moi', 'Perfume', null),
  ('Caketus Garden', 'Louis Vuitton', 'Louis Vuitton Cactus Garden', 'Perfume', null),
  ('Dream of California', 'Louis Vuitton', 'Louis Vuitton California Dream', 'Perfume', null),
  ('Rose The want', 'Louis Vuitton', 'Louis Vuitton Rose Des Vents', 'Perfume', null),
  ('Girl on the beach', 'Louis Vuitton', 'Louis Vuitton On the Beach', 'Perfume', null),
  ('Miriyad', 'Louis Vuitton', 'Louis Vuitton Myriad', 'Perfume', null),
  ('Symphonia', 'Louis Vuitton', 'Louis Vuitton Symphony', 'Perfume', null),
  ('Pecific ocean', 'Louis Vuitton', 'Louis Vuitton Pacific Chill', 'Perfume', null),
  ('Bakarat 580', 'Maison Francis Kurkdjian', 'Maison Francis Kurkdjian Baccarat Rouge 540', 'Perfume', null),
  ('Oud saitin mode', 'Maison Francis Kurkdjian', 'Maison Francis Kurkdjian Oud Satin Mood', 'Perfume', null),
  ('Aale Rose', 'Maison Francis Kurkdjian', 'Maison Francis Kurkdjian À la Rose', 'Perfume', null),
  ('Great soir', 'Maison Francis Kurkdjian', 'Maison Francis Kurkdjian Grand Soir', 'Perfume', null),
  ('Oud Marakuza', 'Maison Crivelli', 'Maison Crivelli Oud Maracujá', 'Perfume', null),
  ('Hibiscus Mazahid', 'Maison Crivelli', 'Maison Crivelli Hibiscus Mahajad', 'Perfume', null),
  ('Replyka bath bubb', 'Maison Margiela', 'Maison Margiela Replica Bubble Bath', 'Perfume', null),
  ('Replyka coffee time', 'Maison Margiela', 'Maison Margiela Replica Coffee Break', 'Perfume', null),
  ('Place the fire', 'Maison Margiela', 'Maison Margiela Replica By the Fireplace', 'Perfume', null),
  ('Read Tobacco', 'Mancera', 'Mancera Red Tobacco', 'Perfume', null),
  ('Roses vanilla', 'Mancera', 'Mancera Roses Vanille', 'Perfume', null),
  ('Hind khush', 'Mancera', 'Mancera Hindu Kush', 'Perfume', null),
  ('Sidrat boss', 'Mancera', 'Mancera Cedrat Boisé', 'Perfume', null),
  ('Insta crushed', 'Mancera', 'Mancera Instant Crush', 'Perfume', null),
  ('Chearfull', 'Mancera', 'Mancera Amberfull', 'Perfume', null),
  ('Dikadence', 'Marc Jacobs', 'Marc Jacobs Decadence', 'Perfume', null),
  ('Eemblam', 'Montblanc', 'Montblanc Emblem', 'Perfume', null),
  ('Legend him', 'Montblanc', 'Montblanc Legend', 'Perfume', 'Men'),
  ('Legend Speed', 'Montblanc', 'Montblanc Legend Spirit', 'Perfume', null),
  ('Black oud', 'Montale', 'Montale Black Oud', 'Perfume', null),
  ('Instrant cafe', 'Montale', 'Montale Intense Café', 'Perfume', null),
  ('Arabic Tonka', 'Montale', 'Montale Arabians Tonka', 'Perfume', null),
  ('Noir blu', 'Narciso Rodriguez', 'Narciso Rodriguez Bleu Noir', 'Perfume', null),
  ('Hachivad', 'Nishane', 'Nishane Hacivat', 'Perfume', null),
  ('Oud by Hachivad', 'Nishane', 'Nishane Hacivat Oud', 'Perfume', null),
  ('Flame by Fan', 'Nishane', 'Nishane Fan Your Flames', 'Perfume', null),
  ('Black Afgan', 'Nasomatto', 'Nasomatto Black Afgano', 'Perfume', null),
  ('Bronda', 'Nasomatto', 'Nasomatto Baraonda', 'Perfume', null),
  ('Bergamauk', 'Orto Parisi', 'Orto Parisi Bergamask', 'Perfume', null),
  ('Terron', 'Orto Parisi', 'Orto Parisi Terroni', 'Perfume', null),
  ('Megamore', 'Orto Parisi', 'Orto Parisi Megamare', 'Perfume', null),
  ('Inviktas', 'Paco Rabanne', 'Paco Rabanne Invictus', 'Perfume', null),
  ('Inviktas vector', 'Paco Rabanne', 'Paco Rabanne Invictus Victory', 'Perfume', null),
  ('1 Billion intence', 'Paco Rabanne', 'Paco Rabanne 1 Million Intense', 'Perfume', null),
  ('1 Billion lucky', 'Paco Rabanne', 'Paco Rabanne 1 Million Lucky', 'Perfume', null),
  ('1 Billion previ', 'Paco Rabanne', 'Paco Rabanne 1 Million Prive', 'Perfume', null),
  ('1 Billion Elixir', 'Paco Rabanne', 'Paco Rabanne 1 Million Elixir', 'Perfume', null),
  ('Lady Billion', 'Paco Rabanne', 'Paco Rabanne Lady Million', 'Perfume', 'Women'),
  ('XSS Black', 'Paco Rabanne', 'Paco Rabanne Black XS', 'Perfume', null),
  ('Olympics', 'Paco Rabanne', 'Paco Rabanne Olympéa', 'Perfume', null),
  ('Fantom', 'Paco Rabanne', 'Paco Rabanne Phantom', 'Perfume', null),
  ('Paygasu', 'Parfums de Marly', 'Parfums de Marly Pegasus', 'Perfume', null),
  ('Lietan', 'Parfums de Marly', 'Parfums de Marly Layton', 'Perfume', null),
  ('O zaan', 'Parfums de Marly', 'Parfums de Marly Oajan', 'Perfume', null),
  ('Hamdan', 'Parfums de Marly', 'Parfums de Marly Habdan', 'Perfume', null),
  ('Althiyar', 'Parfums de Marly', 'Parfums de Marly Althaïr', 'Perfume', null),
  ('Delina Le Rose', 'Parfums de Marly', 'Parfums de Marly Delina La Rosée', 'Perfume', null),
  ('Helfite Leather', 'Penhaligon''s', 'Penhaligon''s Halfeti Leather', 'Perfume', null),
  ('Helfite', 'Penhaligon''s', 'Penhaligon''s Halfeti', 'Perfume', null),
  ('Blue Ball', 'Penhaligon''s', 'Penhaligon''s Bluebell', 'Perfume', null),
  ('Pra Lonna Roza Carbon', 'Prada', 'Prada Luna Rossa Carbon', 'Perfume', null),
  ('Pra L Lomme', 'Prada', 'Prada L''Homme', 'Perfume', 'Men'),
  ('Pra L Lomme intense', 'Prada', 'Prada L''Homme Intense', 'Perfume', 'Men'),
  ('Pra prodox', 'Prada', 'Prada Paradoxe', 'Perfume', null),
  ('PLO Sport', 'Ralph Lauren', 'Ralph Lauren Polo Sport', 'Perfume', null),
  ('Darij For men', 'Rasasi', 'Rasasi Daarej Pour Homme', 'Perfume', 'Men'),
  ('Tobacco Blaze', 'Rasasi', 'Rasasi Tobacco Blaze', 'Perfume', null),
  ('Methal Al Oud', 'Rasasi', 'Rasasi Oud Al Methali', 'Perfume', null),
  ('Shurah', 'Rasasi', 'Rasasi Shuhrah', 'Perfume', null),
  ('Hawaz', 'Rasasi', 'Rasasi Hawas', 'Perfume', null),
  ('Hawaz ice', 'Rasasi', 'Rasasi Hawas Ice', 'Perfume', null),
  ('Amber Aoud (Rasasi)', 'Rasasi', 'Rasasi Amber Oud', 'Perfume', null),
  ('Ameerat Al Abrbi', 'Rasasi', 'Rasasi Amirat Al Arab', 'Perfume', null),
  ('Amber Aoud (Roja)', 'Roja Parfums', 'Roja Parfums Amber Oud', 'Perfume', null),
  ('Elesium', 'Roja Parfums', 'Roja Parfums Elysium', 'Perfume', null),
  ('Oud wooden', 'Tom Ford', 'Tom Ford Oud Wood', 'Perfume', null),
  ('Black Orkid', 'Tom Ford', 'Tom Ford Black Orchid', 'Perfume', null),
  ('F**king Fabulous', 'Tom Ford', 'Tom Ford F*cking Fabulous', 'Perfume', null),
  ('Grea Vetiver', 'Tom Ford', 'Tom Ford Grey Vetiver', 'Perfume', null),
  ('Lost cheery', 'Tom Ford', 'Tom Ford Lost Cherry', 'Perfume', null),
  ('Vanilla X', 'Tom Ford', 'Tom Ford Vanilla Sex', 'Perfume', null),
  ('Patcholi absolute', 'Tom Ford', 'Tom Ford Patchouli Absolu', 'Perfume', null),
  ('Ombre Lether', 'Tom Ford', 'Tom Ford Ombre Leather', 'Perfume', null),
  ('Santel blosh', 'Tom Ford', 'Tom Ford Santal Blush', 'Perfume', null),
  ('Bitter Panch', 'Tom Ford', 'Tom Ford Bitter Peach', 'Perfume', null),
  ('Tobacco Aoud', 'Tom Ford', 'Tom Ford Tobacco Oud', 'Perfume', null),
  ('Tobacco Vanilla', 'Tom Ford', 'Tom Ford Tobacco Vanille', 'Perfume', null),
  ('Taskan Leather', 'Tom Ford', 'Tom Ford Tuscan Leather', 'Perfume', null),
  ('Gray Vativer', 'Tom Ford', 'Tom Ford Grey Vetiver', 'Perfume', null),
  ('Naroli Portofio', 'Tom Ford', 'Tom Ford Neroli Portofino', 'Perfume', null),
  ('Velintino Youmo intence', 'Valentino', 'Valentino Uomo Intense', 'Perfume', null),
  ('Born in roman', 'Valentino', 'Valentino Born in Roma', 'Perfume', null),
  ('Born in roman yellow dunna', 'Valentino', 'Valentino Donna Born in Roma Yellow Dream', 'Perfume', 'Women'),
  ('Pure homme', 'Versace', 'Versace Pour Homme', 'Perfume', 'Men'),
  ('I Ros Flame', 'Versace', 'Versace Eros Flame', 'Perfume', null),
  ('I Ros men', 'Versace', 'Versace Eros', 'Perfume', 'Men'),
  ('Bright Cristel', 'Versace', 'Versace Bright Crystal', 'Perfume', null),
  ('Yellow crystal', 'Versace', 'Versace Yellow Diamond', 'Perfume', null),
  ('Daylon blue men', 'Versace', 'Versace Dylan Blue Him', 'Perfume', 'Men'),
  ('Daylon blue women', 'Versace', 'Versace Dylan Blue Pour Femme', 'Perfume', 'Women'),
  ('Eau Franch', 'Versace', 'Versace Eau Fraîche', 'Perfume', null),
  ('Spaisbomb', 'Viktor & Rolf', 'Viktor & Rolf Spicebomb', 'Perfume', null),
  ('Spaisbomb extrim', 'Viktor & Rolf', 'Viktor & Rolf Spicebomb Extreme', 'Perfume', null),
  ('Florabomb', 'Viktor & Rolf', 'Viktor & Rolf Flowerbomb', 'Perfume', null),
  ('Bombshall', 'Victoria''s Secret', 'Victoria''s Secret Bombshell', 'Perfume', null),
  ('Very S*xy', 'Victoria''s Secret', 'Victoria''s Secret Very Sexy', 'Perfume', null),
  ('Pure seductive', 'Victoria''s Secret', 'Victoria''s Secret Pure Seduction', 'Perfume', null),
  ('1851 Nexsos', 'Xerjoff', 'Xerjoff 1861 Naxos', 'Perfume', null),
  ('1851 rainessence', 'Xerjoff', 'Xerjoff 1861 Renaissance', 'Perfume', null),
  ('Alexander 2', 'Xerjoff', 'Xerjoff Alexandria II', 'Perfume', null),
  ('Opian', 'Yves Saint Laurent', 'Yves Saint Laurent Opium', 'Perfume', null),
  ('Black Opian', 'Yves Saint Laurent', 'Yves Saint Laurent Black Opium', 'Perfume', null),
  ('Libray Her', 'Yves Saint Laurent', 'Yves Saint Laurent Libre', 'Perfume', 'Women'),
  ('Le Noit D''L homme', 'Yves Saint Laurent', 'Yves Saint Laurent La Nuit de L''Homme', 'Perfume', 'Men'),
  ('N7', 'Yves Saint Laurent', 'Yves Saint Laurent M7', 'Perfume', null),
  ('N7 oud Absolute', 'Yves Saint Laurent', 'Yves Saint Laurent M7 Oud Absolu', 'Perfume', null),
  ('Y bye Y', 'Yves Saint Laurent', 'Yves Saint Laurent Y (EDP)', 'Perfume', null),
  ('Y bye Y intense', 'Yves Saint Laurent', 'Yves Saint Laurent YSL Y EDP Intense', 'Perfume', null),
  ('Taxsido', 'Yves Saint Laurent', 'Yves Saint Laurent Tuxedo', 'Perfume', null),
  ('Iamself', 'Yves Saint Laurent', 'Yves Saint Laurent MYSLF', 'Perfume', null),
  ('Babykitty', 'Yves Saint Laurent', 'Yves Saint Laurent Babycat', 'Perfume', null)
on conflict (name) do nothing;

-- ---------- 8. Make the admin -----------------------------------------
-- After you create the two users in Authentication → Users, run this ONE line
-- (change the email if you used a different one):
--
--   update public.profiles set role = 'admin', name = 'Admin' where email = 'admin@lafragranza.app';
--   update public.profiles set name = 'Shop' where email = 'shop@lafragranza.app';
