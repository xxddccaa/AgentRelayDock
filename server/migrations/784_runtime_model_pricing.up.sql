ALTER TABLE agent_runtime ADD COLUMN model_pricing jsonb NOT NULL DEFAULT '{}'::jsonb;
