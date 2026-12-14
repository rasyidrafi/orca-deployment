CREATE TABLE IF NOT EXISTS machines (
 id text PRIMARY KEY, name text NOT NULL, origin text UNIQUE NOT NULL,
 secret text NOT NULL, owner_id text NOT NULL, environment_id text NOT NULL,
 tunnel_id text UNIQUE, dns_record_id text UNIQUE,
 UNIQUE(owner_id,environment_id)
);
