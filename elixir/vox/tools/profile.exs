defmodule Profile do
  @moduledoc false
  @branches [:if, :unless, :case, :cond, :with, :receive, :try, :for, :fn]
  @logical [:and, :or, :&&, :||]

  @doc "Check each hand-written source and example without executing the operator script."
  def check(path) do
    source = File.read!(path)

    if length(String.split(String.trim_trailing(source, "\n"), "\n")) > 500,
      do: raise("#{path} exceeds 500 lines")

    tree = Code.string_to_quoted!(source, token_metadata: true, file: path)

    Macro.prewalk(tree, fn node ->
      check_definition(path, node)
      node
    end)
  end

  defp check_definition(path, {kind, meta, [head | _] = parts})
       when kind in [:def, :defp, :defdelegate, :test] do
    count = arity(head)
    lines = Keyword.get(meta[:end] || meta[:end_of_expression] || meta, :line) - meta[:line] + 1
    {score, depth} = measure(parts, 0)

    for {value, limit, label} <- [
          {count, 4, "parameters"},
          {lines, 100, "lines"},
          {score, 15, "complexity"},
          {depth, 3, "nesting"}
        ],
        value > limit,
        not (kind == :test and label == "lines") do
      raise "#{path}:#{meta[:line]} #{label} #{value} exceeds #{limit}"
    end
  end

  defp check_definition(path, {:dbg, meta, _}), do: raise("debug call in #{path}:#{meta[:line]}")
  defp check_definition(_, _), do: :ok

  defp arity({:when, _, [head | _]}), do: arity(head)
  defp arity({_, _, args}) when is_list(args), do: length(args)
  defp arity(_), do: 0

  defp measure({kind, _, args}, level) when is_list(args) do
    case kind do
      branch when branch in @branches ->
        {score, depth} = measure(args, level + 1)
        {score + level + 1, depth}

      op when op in @logical ->
        {score, depth} = measure(args, level)
        {score + 1, depth}

      _ ->
        measure(args, level)
    end
  end

  defp measure({a, b}, level), do: measure([a, b], level)

  defp measure(nodes, level) when is_list(nodes) do
    Enum.reduce(nodes, {0, level}, fn n, {score, depth} ->
      {cost, nesting} = measure(n, level)
      {score + cost, max(depth, nesting)}
    end)
  end

  defp measure(_, level), do: {0, level}

  @doc "Ensure public functions have documentation or implement a behaviour."
  def docs do
    for module <- Application.spec(:eleven_vox, :modules),
        String.starts_with?(inspect(module), "ElevenVox") do
      {:docs_v1, _, _, _, doc, _, entries} = Code.fetch_docs(module)
      if doc == :none, do: raise("missing module documentation on #{inspect(module)}")

      for {{kind, name, arity}, _, _, :none, _} <- entries,
          kind in [:function, :type, :callback] do
        raise "missing documentation on #{inspect(module)}.#{name}/#{arity}"
      end
    end
  end
end

Path.wildcard("{lib,test,tools}/**/*.{ex,exs}")
|> Enum.reject(&String.starts_with?(&1, "lib/generated/"))
|> Enum.concat([
  "examples/fake_check",
  "examples/live_check",
  "examples/live_check.exs",
  "mix.exs"
])
|> Enum.each(&Profile.check/1)

Profile.docs()

for example <- ["examples/live_check", "examples/live_check.exs", "examples/fake_check"] do
  source = File.read!(example)

  if IO.iodata_to_binary([Code.format_string!(source), "\n"]) != source,
    do: raise("unformatted #{example}")
end
