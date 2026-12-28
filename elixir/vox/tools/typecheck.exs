defmodule VoxTypecheck do
  @moduledoc false

  @doc "Check the SDK contracts with OTP Dialyzer, caching runtime and generated dependency types."
  def run do
    {modules, dependencies} =
      Path.wildcard("_build/dev/lib/*/ebin/*.beam")
      |> Enum.split_with(&String.starts_with?(Path.basename(&1), "Elixir.ElevenVox"))

    if modules == [], do: raise("Compile eleven_vox before checking types")
    plt = cache_path(dependencies)
    unless File.regular?(plt), do: build(plt, dependencies)

    warnings = :dialyzer.run(analysis_type: :succ_typings, init_plt: plt, files: paths(modules))
    Enum.each(warnings, fn warning -> IO.write(:dialyzer.format_warning(warning)) end)
    if warnings != [], do: raise("Dialyzer reported SDK warnings")
  end

  defp cache_path(dependencies) do
    digest = :crypto.hash(:sha256, Enum.map(dependencies, &File.read!/1)) |> Base.encode16()
    ~c"_build/vox-#{System.otp_release()}-#{System.version()}-#{digest}.plt"
  end

  defp paths(files), do: Enum.map(files, &String.to_charlist/1)

  defp build(plt, dependencies) do
    libs =
      Enum.map(
        [:erts, :kernel, :stdlib, :elixir, :crypto, :public_key],
        &:filename.join(:code.lib_dir(&1), ~c"ebin")
      )

    :dialyzer.run(
      analysis_type: :plt_build,
      files_rec: libs,
      files: paths(dependencies),
      output_plt: plt,
      get_warnings: false
    )
  end
end

VoxTypecheck.run()
