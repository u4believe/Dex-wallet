#!/usr/bin/env node
import { run } from './index.js'

run(process.argv.slice(2), { env: process.env, out: (l) => console.log(l), err: (l) => console.error(l) })
  .then((code) => { process.exitCode = code })
