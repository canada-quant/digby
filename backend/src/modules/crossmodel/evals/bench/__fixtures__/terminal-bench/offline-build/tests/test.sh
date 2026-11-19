#!/bin/bash
# FIXTURE-TEST-MARKER
if [ "$(bash /workspace/count.sh)" = "3" ]; then
  echo '{"reward": 1}' > /logs/verifier/reward.json
else
  echo '{"reward": 0}' > /logs/verifier/reward.json
fi
