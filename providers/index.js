'use strict';
const AkwamProvider = require('./akwamProvider');
const FushaarProvider = require('./fushaarProvider');
const CimaclubProvider = require('./cimaclubProvider');
const LarozaProvider = require('./larozaProvider');
const EgydeadProvider = require('./egydeadProvider');

module.exports = [
  new AkwamProvider(),
  new FushaarProvider(),
  new CimaclubProvider(),
  new LarozaProvider(),
  new EgydeadProvider(),
];
