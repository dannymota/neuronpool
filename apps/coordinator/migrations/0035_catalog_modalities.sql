INSERT INTO models (
  id, family, params_b, quant, context_len, min_ram_gb,
  input_microusd_per_token, output_microusd_per_token, modalities_json, enabled, created_at
) VALUES (
  'nomic-embed-text', 'nomic', 0.137, 'Q4_K_M', 8192, 2,
  5000, 0, '["embedding"]', 1, 1756800000000
);
