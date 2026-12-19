-- 012: HNSW vector indexes
--
-- pgvector's HNSW index finds approximate nearest neighbours without reading
-- every row. `vector_cosine_ops` matches the `<=>` cosine distance the search
-- queries order by.
--
-- At the small size of a demo company (a few dozen passages and ten products)
-- Postgres still chooses a sequential scan: the table fits in a couple of
-- pages and an exact scan is faster than consulting an index. The index starts
-- to earn its place as passages grow into the thousands, where scanning every
-- embedding would dominate each search. Check with EXPLAIN before assuming it
-- is used.

create index policy_passages_embedding_hnsw
  on policy_passages using hnsw (embedding vector_cosine_ops);

create index products_description_embedding_hnsw
  on products using hnsw (description_embedding vector_cosine_ops);
