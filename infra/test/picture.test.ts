import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { widthOf } from '../lambda/nest/h264';
import { toPicture } from '../lambda/nest/picture';

// CI sets this to the program that will be deployed. On a computer without it, any installed ffmpeg will do.
process.env.PICTURE_FFMPEG_PATH ??= 'ffmpeg';
const haveFfmpeg = (() => {
  try {
    execFileSync(process.env.PICTURE_FFMPEG_PATH!, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const opts = { skip: haveFfmpeg ? false : 'ffmpeg is not installed here' };

/** One H.264 keyframe of colour bars, 160x90. */
const BARS = Buffer.from('AAAAAWdCwArZAo35MBagQECoAAADAAgAAAMAEHiRMkAAAAABaMuA5LIAAAFliIQFfJigACIZEQSA5PiAAFgeIqSCUUAYjFAAEJOOAAItkcAARO4iCQHJ8QAAsDxFSQSigAEYjFAAEIGOAAItkcAARzoiCQHJ8QAAsDxFSQSigAEYjFAAEI2OAAItkcAARO66eunp66enrp66eunp66enrp//4/BaCrFAAI4gCRFWIBMiATOmmLwe+Ai4gEyIBM6aZ19FOA5MjljIQABCLbbwcgMyDkBmReAkeE78ARdsQJnByAzIgEy1GmopwHEjKWKhAAIVaaeDiAjIOICMisBxIyPNA+bpt4OICMiQmWiuKZAHAAIhCSJYQCVGWJCZEhM7bf//4KxOLxAgVDFHhMnhM9NP+EA+HBYI4HhmQHHnkzXNBNOWB+2EAw/8FniuRCcSTJT9LYkJk8mbi5wBBZE2Qb8EEoFtGcJnPJmv8ePw8FnTiZxECZDf0k3G9YQDAP9AqIMoQATqNPg8MyPDM/gHD/gs79ACLfHhmfMgiEAqBEWEAwD/RDQyKY4+Zgq6mgrFAAIRLYHZJ6UUzMEWZMwR/Utc2KAAIBtIoA==', 'base64');

test('the width is read from a real file', () => assert.equal(widthOf(BARS), 160));

test('a keyframe becomes two JPEGs with its brightness and colour', opts, async () => {
  const p = await toPicture(BARS);
  for (const jpeg of [p.full, p.small]) assert.equal(jpeg.subarray(0, 3).toString('hex'), 'ffd8ff');
  assert.ok(p.brightness > 50 && p.brightness < 200, String(p.brightness));
  assert.ok(p.saturation > 20, String(p.saturation));
});

test('something that is not video fails, and gives no photo', opts, async () => {
  await assert.rejects(toPicture(Buffer.from('not a video at all')));
});
