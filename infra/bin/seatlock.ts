import { App } from 'aws-cdk-lib';
import { buildApp } from '../lib/app.js';

const app = new App();
buildApp(app, { version: process.env.SEATLOCK_VERSION ?? 'dev' });
app.synth();
