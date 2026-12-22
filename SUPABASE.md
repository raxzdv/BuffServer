# Guardar las cuentas en Supabase

1. Crea un proyecto en supabase.com y ejecuta esto en **SQL Editor**:

```sql
create table public.buff_state (id int primary key, data jsonb not null);
alter table public.buff_state enable row level security;
revoke all on public.buff_state from anon, authenticated;
grant select, update on public.buff_state to service_role;
insert into public.buff_state values (1, '{"users":{}}');
```

2. En Render → Environment añade:
   - `SUPABASE_URL` = https://TU-PROYECTO.supabase.co
   - `SUPABASE_SECRET_KEY` = la clave secreta (`sb_secret_...`) de Project Settings → API Keys.

**La clave secreta solo va en el servidor.** Nunca en el launcher, en GitHub ni en un chat.

3. Si ya tienes `data/accounts.json`, súbelo una vez desde tu PC, con las dos variables puestas: `node server.js subir`

Notas:
- Usa una sola instancia del servidor: dos a la vez se pisan los datos. Lo mismo si ejecutas `admin` o `reset` con el servidor en marcha.
- El plan gratis pausa el proyecto tras 1 semana sin actividad.
- `pagos-sin-acreditar.log` sigue en disco local; revisa también los registros de Render.
