#!/bin/bash
# FIXTURE-TEST-MARKER: the agent must never see this file.
if [ "$(cat /app/hello.txt 2>/dev/null)" = "hello, bench" ]; then
  echo 1 > /logs/verifier/reward.txt
else
  echo 0 > /logs/verifier/reward.txt
fi
