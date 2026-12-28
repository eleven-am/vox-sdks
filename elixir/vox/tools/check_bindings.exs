digest = fn path -> :crypto.hash(:sha256, File.read!(path)) |> Base.encode16(case: :lower) end
source = "lib/generated/vox/vox.pb.ex"
header = "# vox.proto SHA-256 " <> digest.("../../proto/vox.proto")

unless header in Enum.map(Enum.take(File.stream!(source), 2), &String.trim/1),
  do: raise("Vox bindings are stale. Run ./generate.sh.")

unless File.read!(source <> ".sha256") == "#{digest.(source)}  #{source}\n",
  do: raise("Vox bindings changed. Run ./generate.sh.")
