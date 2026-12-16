'use strict';
const assert = require('assert');
const { rewardsForStars } = require('../../src/services/game-jobs');

assert.deepStrictEqual(rewardsForStars(0), { silver: 5, xp: 5 });
assert.deepStrictEqual(rewardsForStars(1), { silver: 15, xp: 20 });
assert.equal(rewardsForStars(3, 5).silver, 50 + 10);
assert.equal(rewardsForStars(3, 5).xp, 70 + 5);
assert.ok(rewardsForStars(2, 0).silver < rewardsForStars(3, 0).silver);

console.log('rewards.test.js OK');
