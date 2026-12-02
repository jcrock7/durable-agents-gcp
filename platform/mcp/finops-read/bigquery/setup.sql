-- The FinOps Cost Sentinel's governed definitions over our own Cloud Billing export (M6). Run by
-- scripts/gcp/finops-bigquery.sh, which replaces {{PROJECT}} and {{EXPORT_TABLE}} (the standard
-- "detailed usage cost" export table, gcp_billing_export_resource_v1_<BILLING_ACCOUNT>) and runs it
-- with bq. It creates, in dataset `finops`:
--   costs     the export in the FOCUS 1.0 shape the tools read (the same columns as the Postgres
--             table), one row per export line, plus one row per credit with charge_category Credit;
--             every amount rounded to the cent, so every breakdown adds up to its total exactly
--   coverage  one row per project and day that has export lines, with the last export time
--   owners    application -> team, from resource labels
--   check_* and dimension_key, the same governed checks as the Postgres schema
-- Not yet run against BigQuery: written to the export's documented schema, parsed with sqlglot's
-- BigQuery dialect (platform/mcp/README.md). Read-only for the agent: it only ever SELECTs.

CREATE OR REPLACE VIEW `{{PROJECT}}.finops.costs` AS
WITH lines AS (
  SELECT
    DATE(e.usage_start_time) AS charge_period_start,
    e.project.id AS sub_account_id,
    e.service.description AS service_name,
    e.sku.id AS sku_id,
    e.sku.description AS charge_description,
    e.location.region AS region_id,
    e.resource.global_name AS resource_id,
    e.resource.name AS resource_name,
    e.usage.amount AS consumed_quantity,
    e.usage.unit AS consumed_unit,
    e.cost,
    e.cost_at_list,
    e.cost_type,
    e.credits,
    IF(ARRAY_LENGTH(e.labels) = 0, NULL, (SELECT JSON_OBJECT(ARRAY_AGG(l.key), ARRAY_AGG(l.value)) FROM UNNEST(e.labels) AS l)) AS tags
  FROM `{{EXPORT_TABLE}}` AS e
), categorized AS (
  SELECT
    *,
    CASE
      WHEN service_name IN ('Compute Engine', 'Kubernetes Engine', 'Cloud Run', 'Cloud Functions', 'App Engine') THEN 'Compute'
      WHEN service_name IN ('Cloud Storage', 'Filestore') THEN 'Storage'
      WHEN service_name IN ('Cloud SQL', 'Cloud Spanner', 'Firestore', 'Memorystore for Redis', 'AlloyDB', 'Bigtable') THEN 'Databases'
      WHEN service_name IN ('BigQuery', 'Dataflow', 'Pub/Sub', 'Dataproc') THEN 'Analytics'
      WHEN service_name IN ('Vertex AI', 'Gemini API', 'Cloud Vision API', 'Cloud Natural Language API') THEN 'AI and Machine Learning'
      WHEN service_name IN ('Networking', 'Cloud Load Balancing', 'Cloud DNS', 'Cloud CDN', 'Cloud NAT') THEN 'Networking'
      WHEN service_name IN ('Cloud Logging', 'Cloud Monitoring', 'Secret Manager', 'Cloud Key Management Service (KMS)') THEN 'Management and Governance'
      ELSE 'Other'
    END AS service_category
  FROM lines
)
SELECT
  charge_period_start, sub_account_id, service_name, service_category, region_id, sku_id, charge_description,
  CASE cost_type WHEN 'tax' THEN 'Tax' WHEN 'adjustment' THEN 'Adjustment' ELSE 'Usage' END AS charge_category,
  'Standard' AS pricing_category,
  resource_id, resource_name, CAST(NULL AS STRING) AS resource_type,
  consumed_quantity, consumed_unit,
  ROUND(CAST(IFNULL(cost_at_list, cost) AS NUMERIC), 2) AS list_cost,
  ROUND(CAST(cost AS NUMERIC), 2) AS billed_cost,
  ROUND(CAST(cost AS NUMERIC), 2) AS effective_cost,
  CAST(NULL AS STRING) AS commitment_discount_id,
  tags
FROM categorized
UNION ALL
SELECT
  charge_period_start, sub_account_id, service_name, service_category, region_id, sku_id,
  IFNULL(c.full_name, c.name) AS charge_description,
  'Credit' AS charge_category,
  CAST(NULL AS STRING) AS pricing_category,
  resource_id, resource_name, CAST(NULL AS STRING) AS resource_type,
  0 AS consumed_quantity, 'Credits' AS consumed_unit,
  CAST(0 AS NUMERIC) AS list_cost,
  ROUND(CAST(c.amount AS NUMERIC), 2) AS billed_cost,
  ROUND(CAST(c.amount AS NUMERIC), 2) AS effective_cost,
  CAST(NULL AS STRING) AS commitment_discount_id,
  tags
FROM categorized, UNNEST(credits) AS c;

CREATE OR REPLACE VIEW `{{PROJECT}}.finops.coverage` AS
SELECT DATE(e.usage_start_time) AS day, e.project.id AS sub_account_id, COUNT(*) AS row_count, MAX(e.export_time) AS loaded_at
FROM `{{EXPORT_TABLE}}` AS e
GROUP BY day, sub_account_id;

CREATE OR REPLACE VIEW `{{PROJECT}}.finops.owners` AS
SELECT DISTINCT
  JSON_VALUE(tags, '$.application') AS application,
  IFNULL(JSON_VALUE(tags, '$.team'), '(no team label)') AS team,
  '' AS contact
FROM `{{PROJECT}}.finops.costs`
WHERE JSON_VALUE(tags, '$.application') IS NOT NULL;

CREATE OR REPLACE FUNCTION `{{PROJECT}}.finops.check_dimension`(dimension STRING) AS (
  IF(dimension IN ('', 'service', 'service_category', 'sub_account', 'region', 'sku', 'resource', 'charge_category', 'pricing_category', 'application', 'environment', 'team'),
     TRUE,
     ERROR(CONCAT('unknown dimension ', dimension, ': use service, service_category, sub_account, region, sku, resource, charge_category, pricing_category, application, environment or team')))
);

CREATE OR REPLACE FUNCTION `{{PROJECT}}.finops.check_metric`(metric STRING) AS (
  IF(metric IN ('EffectiveCost', 'BilledCost'), TRUE, ERROR(CONCAT('unknown cost metric ', metric, ': use EffectiveCost or BilledCost')))
);

CREATE OR REPLACE FUNCTION `{{PROJECT}}.finops.check_period`(start_date DATE, end_date DATE) AS (
  IF(end_date < start_date, ERROR('the period ends before it starts'),
     IF(DATE_DIFF(end_date, start_date, DAY) + 1 > 92, ERROR('a period may be at most 92 days'), TRUE))
);

CREATE OR REPLACE FUNCTION `{{PROJECT}}.finops.check_action`(action STRING) AS (
  IF(action IN ('stop_idle', 'rightsize', 'schedule_hours'), TRUE, ERROR(CONCAT('unknown action ', action, ': use stop_idle, rightsize or schedule_hours')))
);

-- A cost row's key in a dimension; untagged and empty values get their own key, never dropped.
CREATE OR REPLACE FUNCTION `{{PROJECT}}.finops.dimension_key`(
  dimension STRING, service_name STRING, service_category STRING, sub_account_id STRING, region_id STRING,
  sku_id STRING, resource_id STRING, charge_category STRING, pricing_category STRING, tags JSON
) AS (
  CASE dimension
    WHEN 'service' THEN service_name
    WHEN 'service_category' THEN service_category
    WHEN 'sub_account' THEN sub_account_id
    WHEN 'region' THEN IFNULL(region_id, '(none)')
    WHEN 'sku' THEN sku_id
    WHEN 'resource' THEN IFNULL(resource_id, '(none)')
    WHEN 'charge_category' THEN charge_category
    WHEN 'pricing_category' THEN IFNULL(pricing_category, '(none)')
    WHEN 'application' THEN IFNULL(JSON_VALUE(tags, '$.application'), '(untagged)')
    WHEN 'environment' THEN IFNULL(JSON_VALUE(tags, '$.environment'), '(untagged)')
    WHEN 'team' THEN IFNULL(JSON_VALUE(tags, '$.team'), '(untagged)')
  END
);
