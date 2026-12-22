ALTER TABLE jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat';
ALTER TABLE jobs ADD COLUMN media_units INTEGER;
ALTER TABLE models ADD COLUMN image_microusd INTEGER;
ALTER TABLE models ADD COLUMN audio_microusd_per_second INTEGER;

INSERT INTO models (
  id, family, params_b, quant, context_len, min_ram_gb,
  input_microusd_per_token, output_microusd_per_token, modalities_json, enabled, created_at,
  image_microusd, audio_microusd_per_second
) VALUES (
  'flux-schnell', 'flux', 12, 'fp16', 256, 12,
  0, 0, '["image"]', 1, 1756800000000,
  10000, NULL
);

INSERT INTO models (
  id, family, params_b, quant, context_len, min_ram_gb,
  input_microusd_per_token, output_microusd_per_token, modalities_json, enabled, created_at,
  image_microusd, audio_microusd_per_second
) VALUES (
  'whisper-small', 'whisper', 0.244, 'ggml', 0, 2,
  0, 0, '["stt"]', 1, 1756800000000,
  NULL, 100
);
