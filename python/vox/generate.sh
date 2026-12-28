#!/bin/sh
set -eu
python -m grpc_tools.protoc -Ieleven_vox=../../proto --python_out=src --pyi_out=src --grpc_python_out=src ../../proto/vox.proto
