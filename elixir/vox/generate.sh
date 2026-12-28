#!/bin/sh
set -eu
mkdir -p _build lib/generated
mix deps.compile protobuf
cat > _build/protoc-gen-elixir <<'PLUGIN'
#!/bin/sh
exec elixir -pa _build/dev/lib/protobuf/ebin -e 'Application.ensure_all_started(:protobuf); Protobuf.Protoc.CLI.main([])'
PLUGIN
chmod +x _build/protoc-gen-elixir
python -m grpc_tools.protoc -I../../proto --plugin=protoc-gen-elixir=_build/protoc-gen-elixir --elixir_out=plugins=grpc:lib/generated ../../proto/vox.proto
python - <<'PYTHON'
from pathlib import Path
source = Path("lib/generated/vox/vox.pb.ex")
source.write_text("# Generated from proto/vox.proto. Do not edit.\n" + source.read_text())
PYTHON
mix format lib/generated/vox/vox.pb.ex
