# Running MessyDesk in production

## Database

You don't need to create the database yourself. On every start the backend:

1. Checks whether the database `DB_NAME` (default `messydesk`) exists in ArcadeDB and creates it if
   it doesn't (`ensureDatabase` in `src/platform/arcade/schema.ts`).
2. Creates any missing types, properties and indexes (`ensureSchema`). This step is idempotent.

This happens whatever `MODE` is set to. Requirements:

- ArcadeDB must be running and reachable at `DB_HOST`/`DB_PORT`. If it can't be reached, the
  backend tries once more after 10 seconds and then exits. The log says why it failed.
- `DB_PASSWORD` (the password of `DB_USER`, default `root`) must be set, or the backend exits at
  startup.
- Set `LEGACY_ARCADEDB=false` when you use a newer ArcadeDB than 23.7.1.

### When DB_USER is not root

ArcadeDB only lets `root` create databases. With any other `DB_USER` the startup fails with
`Response code 403 (Only root user is authorized to execute server commands)`. Create the empty
database once as root and restart MessyDesk:

```bash
curl -u root:ROOT_PASSWORD -H 'Content-Type: application/json' \
  -d '{"command":"create database messydesk"}' https://arcadedb.example.org/api/v1/server
```

`DB_USER` needs admin rights on that database (it creates the schema). MessyDesk sees the database
is still empty and sets it up exactly as it would a database it created itself.

All variables are listed in [wiki/environment-variables.md](../wiki/environment-variables.md).

## Initial user

On every start the backend also makes sure that the default admin user `local.user@localhost`
(`access: admin`) exists (`ensureDefaultAdmin` in `src/modules/users/users.ts`).

In production the backend trusts the `mail` header set by the SSO proxy (Shibboleth etc.). To add
your real first admin, call the backend directly (bypassing the proxy) as the default admin:

```bash
curl -X POST http://localhost:8200/api/users \
  -H 'mail: local.user@localhost' \
  -H 'Content-Type: application/json' \
  -d '{"id":"you@example.org","label":"Your Name","access":"admin"}'
```

- `id` must be a valid e-mail address and must match exactly what your SSO puts in the `mail`
  header.
- Defaults for omitted fields: `group: user`, `access: user`, `service_groups: ["OSC"]`.

After that, log in through the proxy and add other users in the Admin page. People who log in via
SSO but have no account can ask for access (`POST /api/permissions/request`). Their requests show
up in the Admin page.

## Security

- The default admin `local.user@localhost` always exists, and is recreated on startup if you
  delete it. Anyone who can send `mail: local.user@localhost` to the backend gets admin rights.
- Never expose the backend port (8200) directly. Your reverse proxy must always overwrite or strip
  any `mail` header sent by clients.
- Set `SERVICE_TOKEN` and configure MD-consumers to use it. Then set
  `SERVICE_AUTH_LEGACY_MAIL=false`, so consumers no longer log in through the default admin's
  `mail` header.
- Setting `active: false` on a user does **not** currently block logins (authentication doesn't
  check it).
