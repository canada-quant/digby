# LDAP and Active Directory sign-in

People can sign in to a self-hosted Digby with their directory account: an
OpenLDAP, 389 Directory Server, FreeIPA or Active Directory username and
password. The first time someone signs in this way, Digby creates their account.
Directory groups can decide who may sign in at all, and who is an admin.

Directory sign-in is **off by default**. Nothing connects to a directory until
you set `LDAP_URL`. The client is built into the backend
(`backend/src/modules/auth/ldap/`) and needs no extra package, so it works on an
air-gapped install too.

Password sign-in keeps working alongside it. An admin with a local password can
always get in, even when the directory is down.

## How a directory sign-in works

1. The login page asks `GET /api/auth/ldap/status`. When directory sign-in is
   on, it shows **Sign in with your directory account**.
2. The user enters their directory username and password.
3. An empty password is refused straight away. Nothing is sent to the directory
   (see [Security](#security)).
4. Digby connects over LDAPS, or upgrades the connection with StartTLS, and
   verifies the server's certificate.
5. Digby binds as the service account (`LDAP_BIND_DN`), then searches
   `LDAP_SEARCH_BASE` for an entry whose `LDAP_USER_FILTER_ATTR` equals the
   username.
6. The search must find exactly one entry. No entry, or more than one, is a
   failed sign-in.
7. Still as the service account, Digby checks the admin and allowed groups.
8. Digby binds as the user's own DN with the password they typed. Only the
   directory's "success" answer counts.
9. Digby finds the user's Digby account, or creates one (see
   [Accounts](#accounts)), and signs them in. They get the same session cookies
   as a password sign-in.

The same per-account lockout as password sign-in applies: 10 failed attempts in
15 minutes lock that username, with a growing delay after the 4th. Requests are
also rate-limited per IP address together with `/api/auth/login`.

## Quick start

Add the variables to `.env`. `docker-compose.selfhost.yml` forwards them to the
backend. Then restart the backend:

```bash
docker compose -f docker-compose.selfhost.yml up -d backend
```

### OpenLDAP

```bash
LDAP_URL=ldaps://ldap.corp.example.com
LDAP_BIND_DN=cn=digby-svc,ou=services,dc=corp,dc=example,dc=com
LDAP_BIND_PASSWORD=<the service account's password>
LDAP_SEARCH_BASE=ou=people,dc=corp,dc=example,dc=com
LDAP_USER_FILTER_ATTR=uid
LDAP_ADMIN_GROUP_DN=cn=digby-admins,ou=groups,dc=corp,dc=example,dc=com
LDAP_ALLOWED_GROUP_DN=cn=digby-users,ou=groups,dc=corp,dc=example,dc=com
```

### Active Directory

```bash
LDAP_URL=ldaps://dc1.corp.example.com
LDAP_BIND_DN=CN=Digby Service,OU=Service Accounts,DC=corp,DC=example,DC=com
LDAP_BIND_PASSWORD=<the service account's password>
LDAP_SEARCH_BASE=OU=Staff,DC=corp,DC=example,DC=com
LDAP_USER_FILTER_ATTR=sAMAccountName
LDAP_EMAIL_ATTR=mail
LDAP_ADMIN_GROUP_DN=CN=Digby Admins,OU=Groups,DC=corp,DC=example,DC=com
LDAP_ALLOWED_GROUP_DN=CN=Digby Users,OU=Groups,DC=corp,DC=example,DC=com
```

For sign-in with `jane@corp.example.com` instead of `jane`, set
`LDAP_USER_FILTER_ATTR=userPrincipalName`.

The service account only needs to read user and group entries. A normal
domain user is enough on Active Directory. On OpenLDAP, give it read access to
the search base and the group entries, and nothing more.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `LDAP_URL` | unset (off) | `ldaps://host[:636]`, or `ldap://host[:389]` together with `LDAP_STARTTLS=true`. No path or credentials in the URL. |
| `LDAP_STARTTLS` | `false` | Upgrade an `ldap://` connection to TLS before anything else is sent. |
| `LDAP_ALLOW_INSECURE` | `false` | Allow plain `ldap://` with no TLS. **Labs only**: every password, the service account's included, crosses the network in clear text. |
| `LDAP_CA_FILE` | unset | A PEM CA bundle (for example your internal CA), trusted in addition to the system CAs. |
| `LDAP_BIND_DN` | unset | The service account's DN. Leave it and the password empty for an anonymous search, if your directory allows that. |
| `LDAP_BIND_PASSWORD` | unset | The service account's password. Required when `LDAP_BIND_DN` is set. |
| `LDAP_SEARCH_BASE` | required | Where users are searched, with scope subtree. |
| `LDAP_USER_FILTER_ATTR` | `uid` | The attribute the sign-in name is matched against. It must be unique per user: `sAMAccountName` or `userPrincipalName` on Active Directory. |
| `LDAP_EMAIL_ATTR` | `mail` | The attribute holding the user's email address. |
| `LDAP_ADMIN_GROUP_DN` | unset | Members of this group are Digby admins. See [Groups](#groups). |
| `LDAP_ALLOWED_GROUP_DN` | unset | Only members of this group may sign in. Unset means anyone the search finds. |
| `LDAP_GROUP_MEMBER_ATTR` | `member` | The attribute a group entry lists its members in, used when a user entry has no `memberOf`. Use `uniqueMember` for `groupOfUniqueNames`. |
| `LDAP_JIT_PROVISION` | `true` | Create a Digby account on someone's first directory sign-in. |
| `LDAP_LINK_EXISTING_ACCOUNTS` | `false` | Link a directory sign-in to an existing Digby account with the same email. See [Accounts](#accounts). |
| `LDAP_ALLOWED_EMAIL_DOMAINS` | unset | Comma-separated domains. When set, only these email domains are created or linked. |
| `LDAP_TIMEOUT_MS` | `10000` | The deadline for connecting and for each directory operation, in ms (1000 to 60000). |

A setting Digby cannot use, such as a malformed DN or a plain `ldap://` URL, is
named in the backend log. The login page only says that directory sign-in is
misconfigured.

## TLS

Use **LDAPS** (`ldaps://`, port 636) when your directory offers it. Otherwise use
**StartTLS**: `ldap://` (port 389) with `LDAP_STARTTLS=true`. Digby upgrades the
connection before it sends any credential. If the server refuses StartTLS, or
sends anything unexpected around the upgrade, Digby gives up and sends nothing.

The certificate is always verified, and the name in `LDAP_URL` must match it.
There is no setting to turn verification off. If your directory uses an internal
CA, give Digby that CA:

```bash
LDAP_CA_FILE=/etc/digby/ldap/ca.crt
```

The path is inside the backend container. Mount the file with a compose
override next to your compose file:

```yaml
# docker-compose.ldap.yml
services:
  backend:
    volumes:
      - ./ldap-ca.crt:/etc/digby/ldap/ca.crt:ro
```

```bash
docker compose -f docker-compose.selfhost.yml -f docker-compose.ldap.yml up -d backend
```

To get the CA from Active Directory, export the root certificate of your
enterprise CA (`certutil -ca.cert ca.cer`, then convert it with
`openssl x509 -inform der -in ca.cer -out ldap-ca.crt`).

## Groups

Group membership is read from the user entry's `memberOf` attribute. Active
Directory always fills it in, and OpenLDAP does with the `memberof` overlay.
When the group is not in `memberOf`, Digby reads the group entry itself and
checks its `LDAP_GROUP_MEMBER_ATTR` for the user's DN. That covers OpenLDAP
without the overlay. DNs are compared without regard to case or spacing, so
`CN=Digby Admins, OU=Groups` matches `cn=digby admins,ou=groups`.

- **`LDAP_ALLOWED_GROUP_DN`**: a correct password from someone outside this group
  is refused with "Your directory account is not permitted to sign in here".
  This also applies to people who already have a Digby account. Put your admins
  in this group too.
- **`LDAP_ADMIN_GROUP_DN`**: the directory decides who is an admin, for accounts
  that sign in through the directory. A member is made an admin when they sign
  in, and a non-member has the admin role removed when they sign in. The last
  remaining admin is never demoted, so the instance cannot lose its admin
  panel; the backend log says so instead. When this is unset, the directory
  never changes anyone's role.

Nested groups are not followed: a user must be a direct member of the group.
On Active Directory, add users to the Digby groups directly, or use a group
that holds them directly.

## Accounts

The link between a directory entry and a Digby account is the entry's stable ID:
`objectGUID` on Active Directory, `entryUUID` on OpenLDAP, or the DN when the
directory has neither. Digby stores a hash of that ID, not the DN.

- **First sign-in, no Digby account with that email**: Digby creates one. It has
  no local password, the email counts as verified, and its role is admin if the
  user is in `LDAP_ADMIN_GROUP_DN`. Turn this off with `LDAP_JIT_PROVISION=false`
  if you create accounts yourself.
- **Later sign-ins**: the stored link decides the account. If the user's `mail`
  changes in the directory, they still sign in to the same Digby account.
- **A Digby account with that email already exists**: by default the sign-in is
  refused, and the user is told to sign in with their password. Set
  `LDAP_LINK_EXISTING_ACCOUNTS=true` to link the two instead. Turn this on only
  if your users **cannot change their own `mail` attribute**. If they can (a
  common OpenLDAP access rule is `by self write`), any directory user could set
  their `mail` to an existing person's address, including an admin's, and take
  over that account.
- **Digby Kids accounts** are never created, linked or signed in to through the
  directory. A child account signs in with its own password.
- **Deactivated accounts** stay out, with the same answer a password sign-in
  gets.
- **No email in the directory entry**: a new account cannot be created or linked.
  Fill in the attribute, or point `LDAP_EMAIL_ATTR` at the right one.

Every account created or linked by a directory sign-in, every admin role the
directory grants or removes, and every directory sign-in is written to the
user's audit log (`ldap.jit.provisioned`, `ldap.account.linked`,
`ldap.admin.granted`, `ldap.admin.revoked`, `ldap.login.succeeded`).

## Kubernetes (Helm)

The chart has an `ldap:` block in `charts/digby/values.yaml`. The bind password
and the CA bundle come from Secrets:

```yaml
ldap:
  url: ldaps://dc1.corp.example.com
  bindDn: CN=Digby Service,OU=Service Accounts,DC=corp,DC=example,DC=com
  bindPasswordSecretRef: { name: digby-ldap, key: ldap-bind-password }
  searchBase: OU=Staff,DC=corp,DC=example,DC=com
  userFilterAttr: sAMAccountName
  adminGroupDn: CN=Digby Admins,OU=Groups,DC=corp,DC=example,DC=com
  allowedGroupDn: CN=Digby Users,OU=Groups,DC=corp,DC=example,DC=com
  caSecretRef: { name: digby-ldap, key: ca.crt }
```

```bash
kubectl create secret generic digby-ldap \
  --from-literal=ldap-bind-password='<the service account password>' \
  --from-file=ca.crt=./ldap-ca.crt
```

The remaining settings (`LDAP_JIT_PROVISION`, `LDAP_LINK_EXISTING_ACCOUNTS` and
the others) can go in the backend's env Secret. The chart's default-deny egress
policy blocks the directory until you allow it: add an egress rule for your
directory's address and port to your own NetworkPolicy.

## Security

- **An empty password is never sent.** A bind with a DN and an empty password is
  an "unauthenticated bind" (RFC 4513 §5.1.2), and many directories answer it
  with success. Digby refuses an empty password before it connects, and only
  binds as a DN the search returned. A successful anonymous bind can never count
  as a sign-in.
- **The username cannot change the search.** It is sent as the value of an
  equality filter, built in the protocol's binary form, never pasted into a
  filter string. `*`, `(`, `)` and `\` are matched as ordinary characters, so
  `*` or `admin)(uid=*` finds nobody.
- **Wrong password, unknown user and ambiguous user get the same answer**
  (`Invalid credentials`), and all three count toward the lockout. A directory
  that is down or misconfigured answers 503 and does not count against the user.
- **TLS is always verified**, with TLS 1.2 or later. Plain `ldap://` needs
  `LDAP_ALLOW_INSECURE=true`, and that setting is for labs only.
- **Responses are bounded.** Each operation must finish within
  `LDAP_TIMEOUT_MS`, and oversized or unexpected responses close the connection.

## Troubleshooting

The backend log names the cause. Search it for `ldap:`.

| What you see | Likely cause |
|---|---|
| The login page has no directory option | `LDAP_URL` is not reaching the backend. Check `.env`, then restart the backend container. |
| "Directory sign-in is misconfigured" | The log names the setting: a plain `ldap://` URL without StartTLS, a malformed DN, a bind DN without a password, or a wrong service-account password. |
| "The directory is not reachable right now" | The network (a firewall, or the chart's egress policy), the port, or TLS. `directory tls:` in the log means the certificate is not trusted (set `LDAP_CA_FILE`) or does not match the name in `LDAP_URL`. |
| "Invalid credentials" for a correct password | The username matched no entry: check `LDAP_SEARCH_BASE` and `LDAP_USER_FILTER_ATTR`. A `matched more than one entry` warning means the attribute is not unique. On Active Directory, a disabled or locked account also answers this way. |
| "not permitted to sign in here" | The user is not a direct member of `LDAP_ALLOWED_GROUP_DN`, or the email domain is not in `LDAP_ALLOWED_EMAIL_DOMAINS`. |
| "An account with this email already exists" | A Digby account with that email exists and is not linked. The user can sign in with their password, or see `LDAP_LINK_EXISTING_ACCOUNTS`. |
| "has no email address" | The entry has no `LDAP_EMAIL_ATTR` value. |

To see what Digby's search sees, run the same search with `ldapsearch` from the
backend's network, as the service account:

```bash
ldapsearch -H ldaps://dc1.corp.example.com -D 'cn=digby-svc,ou=services,dc=corp,dc=example,dc=com' -W \
  -b 'ou=people,dc=corp,dc=example,dc=com' -s sub '(uid=jane)' mail displayName memberOf entryUUID
```

If the username contains `*`, `(`, `)`, `\` or a NUL character, escape it in
that filter as `\2a`, `\28`, `\29`, `\5c` and `\00` (RFC 4515). Digby's own
log lines show filters escaped this way.
