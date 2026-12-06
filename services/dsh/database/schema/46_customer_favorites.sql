-- Private Customer preferences, owned by DSH and never a publication grant.
CREATE TABLE __SCHEMA__.customer_favorite_stores (
    actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(actor_id)),
    store_id text NOT NULL REFERENCES __SCHEMA__.stores(id) ON DELETE RESTRICT,
    PRIMARY KEY (actor_id,store_id)
);
