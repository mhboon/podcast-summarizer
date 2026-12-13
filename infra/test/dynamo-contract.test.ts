import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { awsAudioIO } from '../lambda/audio/handler';
import { awsDeps } from '../lambda/mcp/aws-deps';
import { awsIo } from '../lambda/pipeline/aws-io';
import { dynamoLeaseStore, renewLease } from '../lambda/shared/dynamo-lease';
import type { AudioArtifact } from '../lambda/shared/model';

/**
 * DynamoDB rejects a request whose expression placeholders and attribute maps do not match exactly: a value or name
 * that no expression uses, or one that is used but missing, is a ValidationException. Fakes in other tests cannot see
 * that, and it only showed in production (the refresh path of the claim). This test runs every DynamoDB call the app
 * makes through the real code, captures what would be sent, and checks it the way DynamoDB does.
 */
process.env.JOBS_TABLE = 'jobs';
process.env.ARTIFACTS_TABLE = 'artifacts';
process.env.DATA_BUCKET = 'bucket';
process.env.STATE_MACHINE_ARN = 'arn:aws:states:eu-west-1:111111111111:stateMachine:x';
process.env.AUDIO_FUNCTION = 'audio-fn';

type Input = Record<string, unknown>;
const sent: { command: string; input: Input }[] = [];
const proto = DynamoDBDocumentClient.prototype as unknown as { send: (cmd: { constructor: { name: string }; input: Input }) => Promise<unknown> };
const realSend = proto.send;
proto.send = async function (cmd) {
  sent.push({ command: cmd.constructor.name, input: cmd.input });
  return { Item: undefined, Items: [] };
};
process.on('exit', () => void (proto.send = realSend));

const EXPRESSIONS = ['UpdateExpression', 'ConditionExpression', 'KeyConditionExpression', 'FilterExpression', 'ProjectionExpression'];
const KEYWORDS = new Set(['SET', 'REMOVE', 'ADD', 'DELETE', 'AND', 'OR', 'NOT', 'attribute_exists', 'attribute_not_exists', 'if_not_exists', 'begins_with', 'contains', 'size', 'attribute_type', 'list_append']);
/** DynamoDB's reserved words (docs.aws.amazon.com/amazondynamodb/latest/developerguide/ReservedWords.html, read 2026-12-13). They must be aliased with #name. */
const RESERVED = new Set(
  [
    'ABORT ABSOLUTE ACTION ADD AFTER AGENT AGGREGATE ALL ALLOCATE ALTER ANALYZE AND ANY ARCHIVE ARE ARRAY AS ASC',
    'ASCII ASENSITIVE ASSERTION ASYMMETRIC AT ATOMIC ATTACH ATTRIBUTE AUTH AUTHORIZATION AUTHORIZE AUTO AVG BACK',
    'BACKUP BASE BATCH BEFORE BEGIN BETWEEN BIGINT BINARY BIT BLOB BLOCK BOOLEAN BOTH BREADTH BUCKET BULK BY BYTE',
    'CALL CALLED CALLING CAPACITY CASCADE CASCADED CASE CAST CATALOG CHAR CHARACTER CHECK CLASS CLOB CLOSE CLUSTER',
    'CLUSTERED CLUSTERING CLUSTERS COALESCE COLLATE COLLATION COLLECTION COLUMN COLUMNS COMBINE COMMENT COMMIT',
    'COMPACT COMPILE COMPRESS CONDITION CONFLICT CONNECT CONNECTION CONSISTENCY CONSISTENT CONSTRAINT CONSTRAINTS',
    'CONSTRUCTOR CONSUMED CONTINUE CONVERT COPY CORRESPONDING COUNT COUNTER CREATE CROSS CUBE CURRENT CURSOR CYCLE',
    'DATA DATABASE DATE DATETIME DAY DEALLOCATE DEC DECIMAL DECLARE DEFAULT DEFERRABLE DEFERRED DEFINE DEFINED',
    'DEFINITION DELETE DELIMITED DEPTH DEREF DESC DESCRIBE DESCRIPTOR DETACH DETERMINISTIC DIAGNOSTICS DIRECTORIES',
    'DISABLE DISCONNECT DISTINCT DISTRIBUTE DO DOMAIN DOUBLE DROP DUMP DURATION DYNAMIC EACH ELEMENT ELSE ELSEIF',
    'EMPTY ENABLE END EQUAL EQUALS ERROR ESCAPE ESCAPED EVAL EVALUATE EXCEEDED EXCEPT EXCEPTION EXCEPTIONS',
    'EXCLUSIVE EXEC EXECUTE EXISTS EXIT EXPLAIN EXPLODE EXPORT EXPRESSION EXTENDED EXTERNAL EXTRACT FAIL FALSE',
    'FAMILY FETCH FIELDS FILE FILTER FILTERING FINAL FINISH FIRST FIXED FLATTERN FLOAT FOR FORCE FOREIGN FORMAT',
    'FORWARD FOUND FREE FROM FULL FUNCTION FUNCTIONS GENERAL GENERATE GET GLOB GLOBAL GO GOTO GRANT GREATER GROUP',
    'GROUPING HANDLER HASH HAVE HAVING HEAP HIDDEN HOLD HOUR IDENTIFIED IDENTITY IF IGNORE IMMEDIATE IMPORT IN',
    'INCLUDING INCLUSIVE INCREMENT INCREMENTAL INDEXED INDEXES INDICATOR INFINITE INITIALLY INLINE INNER INNTER',
    'INOUT INPUT INSENSITIVE INSERT INSTEAD INT INTEGER INTERSECT INTERVAL INTO INVALIDATE IS ISOLATION ITEM ITEMS',
    'ITERATE JOIN KEY KEYS LAG LANGUAGE LARGE LAST LATERAL LEAD LEADING LEAVE LEFT LENGTH LESS LEVEL LIKE LIMIT',
    'LIMITED LINES LIST LOAD LOCAL LOCALTIME LOCALTIMESTAMP LOCATION LOCATOR LOCK LOCKS LOG LOGED LONG LOOP LOWER',
    'MAP MATCH MATERIALIZED MAX MAXLEN MEMBER MERGE METHOD METRICS MIN MINUS MINUTE MISSING MOD MODE MODIFIES',
    'MODIFY MODULE MONTH MULTI MULTISET NAME NAMES NATIONAL NATURAL NCHAR NCLOB NEW NO NONE NOT NULL NULLIF NUMBER',
    'NUMERIC OBJECT OF OFFLINE OFFSET OLD ON ONLINE ONLY OPAQUE OPEN OPERATOR OPTION OR ORDER ORDINALITY OTHER',
    'OTHERS OUT OUTER OUTPUT OVER OVERLAPS OVERRIDE OWNER PAD PARALLEL PARAMETER PARAMETERS PARTIAL PARTITION',
    'PARTITIONED PARTITIONS PATH PERCENT PERCENTILE PERMISSION PERMISSIONS PIPE PIPELINED PLAN POOL POSITION',
    'PRECISION PREPARE PRESERVE PRIMARY PRIOR PRIVATE PRIVILEGES PROCEDURE PROCESSED PROJECT PROJECTION PROPERTY',
    'PROVISIONING PUBLIC PUT QUERY QUIT QUORUM RAISE RANDOM RANGE RANK RAW READ READS REAL REBUILD RECORD RECURSIVE',
    'REDUCE REF REFERENCE REFERENCES REFERENCING REGEXP REGION REINDEX RELATIVE RELEASE REMAINDER RENAME REPEAT',
    'REPLACE REQUEST RESET RESIGNAL RESOURCE RESPONSE RESTORE RESTRICT RESULT RETURN RETURNING RETURNS REVERSE',
    'REVOKE RIGHT ROLE ROLES ROLLBACK ROLLUP ROUTINE ROW ROWS RULE RULES SAMPLE SATISFIES SAVE SAVEPOINT SCAN',
    'SCHEMA SCOPE SCROLL SEARCH SECOND SECTION SEGMENT SEGMENTS SELECT SELF SEMI SENSITIVE SEPARATE SEQUENCE',
    'SERIALIZABLE SESSION SET SETS SHARD SHARE SHARED SHORT SHOW SIGNAL SIMILAR SIZE SKEWED SMALLINT SNAPSHOT SOME',
    'SOURCE SPACE SPACES SPARSE SPECIFIC SPECIFICTYPE SPLIT SQL SQLCODE SQLERROR SQLEXCEPTION SQLSTATE SQLWARNING',
    'START STATE STATIC STATUS STORAGE STORE STORED STREAM STRING STRUCT STYLE SUB SUBMULTISET SUBPARTITION',
    'SUBSTRING SUBTYPE SUM SUPER SYMMETRIC SYNONYM SYSTEM TABLE TABLESAMPLE TEMP TEMPORARY TERMINATED TEXT THAN',
    'THEN THROUGHPUT TIME TIMESTAMP TIMEZONE TINYINT TO TOKEN TOTAL TOUCH TRAILING TRANSACTION TRANSFORM TRANSLATE',
    'TRANSLATION TREAT TRIGGER TRIM TRUE TRUNCATE TTL TUPLE TYPE UNDER UNDO UNION UNIQUE UNIT UNKNOWN UNLOGGED',
    'UNNEST UNPROCESSED UNSIGNED UNTIL UPDATE UPPER URL USAGE USE USER USERS USING UUID VACUUM VALUE VALUED VALUES',
    'VARCHAR VARIABLE VARIANCE VARINT VARYING VIEW VIEWS VIRTUAL VOID WAIT WHEN WHENEVER WHERE WHILE WINDOW WITH',
    'WITHIN WITHOUT WORK WRAPPED WRITE YEAR ZONE',
  ]
    .join(' ')
    .split(' ')
);

function problems(command: string, input: Input): string[] {
  const out: string[] = [];
  const text = EXPRESSIONS.map((k) => String(input[k] ?? '')).join(' ');
  const names = Object.keys((input.ExpressionAttributeNames as object | undefined) ?? {});
  const values = Object.keys((input.ExpressionAttributeValues as object | undefined) ?? {});
  const usedNames = new Set(text.match(/#\w+/g) ?? []);
  const usedValues = new Set(text.match(/:\w+/g) ?? []);
  for (const n of names) if (!usedNames.has(n)) out.push(`name ${n} is sent but no expression uses it`);
  for (const n of usedNames) if (!names.includes(n)) out.push(`name ${n} is used but not sent`);
  for (const v of values) if (!usedValues.has(v)) out.push(`value ${v} is sent but no expression uses it`);
  for (const v of usedValues) if (!values.includes(v)) out.push(`value ${v} is used but not sent`);
  for (const word of text.replace(/#\w+|:\w+/g, ' ').match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
    if (!KEYWORDS.has(word) && RESERVED.has(word.toUpperCase())) out.push(`${word} is a DynamoDB reserved word and must be aliased`);
  }
  if (!input.TableName) out.push('no TableName');
  return out.map((p) => `${command} ${JSON.stringify(input.Key ?? input.IndexName ?? '')}: ${p}`);
}

const AUDIO: AudioArtifact = { artifactKey: 'gen#0123456789abcdef0123456789abcdef', kind: 'audio', status: 'processing', createdAt: 'x', startedAt: 1, transcriptId: 't1', voice: 'Laura', steps: [{ type: 'narration', text: 'x' }], createdBy: 'u', expiresAt: 9e9 };

test('every DynamoDB call the app makes has expressions and attribute maps that match exactly', async () => {
  sent.length = 0;
  const io = awsIo();
  await io.getItem('k');
  await io.putItem({ artifactKey: 'k', status: 'done' });
  await io.updateJob('j', { status: 'failed', error: 'x', progress: 0.5 });
  // both ways of claiming: the refresh path once had a value its condition did not use
  for (const refresh of [false, true]) {
    await io.leases.tryClaim('transcript#k', 'job-1', 1000, 2000, refresh);
  }
  await io.leases.get('transcript#k');
  await io.completeWork('transcript#k', 'job-1', { kind: 'transcript', s3Key: 'transcripts/x.json', durationSec: 3 });
  await io.failWork('transcript#k', 'job-1');
  await renewLease({ send: async (c: { input: Input }) => void sent.push({ command: 'UpdateCommand', input: c.input }) } as never, 'artifacts', 'k', 'job-1', 3000);

  const deps = awsDeps();
  await deps.getJob('j');
  await deps.getTranscriptArtifact('t');
  await deps.listTranscripts(5);
  await deps.listActiveJobs('u');
  await deps.createJob({ jobId: 'j', userId: 'u', createdAt: 'x', status: 'queued', sourceUrl: 'https://x.example/', expiresAt: 1 });
  await deps.markJobFailed('j', 'nope');
  await deps.takeDailySlot('u', '2026-12-13', 10);
  await deps.saveSpeakerNames('t', { spk_1: 'A' });
  await deps.getAudioArtifact(AUDIO.artifactKey);
  await deps.claimAudio(AUDIO, 100);
  await deps.markAudioFailed(AUDIO.artifactKey, 'nope');

  const audio = awsAudioIO();
  await audio.getAudio(AUDIO.artifactKey);
  await audio.getTranscript('t1');
  await audio.markReady(AUDIO.artifactKey, { s3Key: 'generated/x.mp3', durationSec: 3, bytes: 5, cost: { estimate: true, currency: 'USD', priceTable: 'x', cacheHit: false, lines: [], totalUsd: 0, savedUsd: 0 } });
  await audio.markFailed(AUDIO.artifactKey, 'nope');

  assert.ok(sent.length >= 24, `captured ${sent.length} calls`);
  const found = sent.flatMap((s) => problems(s.command, s.input));
  assert.deepEqual(found, []);
});

test('the check itself catches the mistakes it is for', () => {
  assert.match(problems('Update', { TableName: 't', UpdateExpression: 'SET a = :a', ExpressionAttributeValues: { ':a': 1, ':b': 2 } }).join(), /value :b is sent but no expression uses it/);
  assert.match(problems('Update', { TableName: 't', UpdateExpression: 'SET a = :a', ExpressionAttributeValues: {} }).join(), /value :a is used but not sent/);
  assert.match(problems('Update', { TableName: 't', UpdateExpression: 'SET #a = :a', ExpressionAttributeNames: { '#a': 'x', '#b': 'y' }, ExpressionAttributeValues: { ':a': 1 } }).join(), /name #b is sent/);
  assert.match(problems('Update', { TableName: 't', UpdateExpression: 'SET status = :a', ExpressionAttributeValues: { ':a': 1 } }).join(), /status is a DynamoDB reserved word/);
  assert.deepEqual(problems('Update', { TableName: 't', UpdateExpression: 'SET #s = :a', ConditionExpression: 'attribute_not_exists(k)', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':a': 1 } }), []);
});

test('the claim sends exactly the values its condition uses, in both modes', async () => {
  const calls: Input[] = [];
  const db = { send: async (c: { input: Input }) => void calls.push(c.input) };
  await dynamoLeaseStore(db as never, 'artifacts').tryClaim('k', 'o', 1, 2, true);
  await dynamoLeaseStore(db as never, 'artifacts').tryClaim('k', 'o', 1, 2, false);
  assert.deepEqual(Object.keys(calls[0].ExpressionAttributeValues as object).sort(), [':cleanup', ':lease', ':now', ':owner', ':running']);
  assert.deepEqual(Object.keys(calls[1].ExpressionAttributeValues as object).sort(), [':cleanup', ':done', ':failed', ':lease', ':now', ':owner', ':running']);
});
