defmodule InternalExports do
  @moduledoc false

  @doc "Check direct calls between SDK modules, excluding runtime callbacks and external APIs."
  def check do
    modules = Application.spec(:eleven_vox, :modules)
    calls = modules |> Enum.flat_map(&imports/1) |> MapSet.new()

    for module <- modules,
        String.starts_with?(inspect(module), "ElevenVox."),
        {:docs_v1, _, _, _, :hidden, _, entries} <- [Code.fetch_docs(module)],
        {{:function, name, arity}, _, _, doc, meta} <- entries,
        doc != :hidden,
        {name, arity} != {:child_spec, 1},
        not used?(calls, {module, name, arity}, meta) do
      raise "unused internal function #{inspect(module)}.#{name}/#{arity}"
    end
  end

  defp imports(module) do
    {:ok, {_, [imports: list]}} = :beam_lib.chunks(:code.which(module), [:imports])
    list
  end

  defp used?(calls, {module, name, arity}, meta) do
    Enum.any?(0..Map.get(meta, :defaults, 0), fn n ->
      MapSet.member?(calls, {module, name, arity - n})
    end)
  end
end

InternalExports.check()
