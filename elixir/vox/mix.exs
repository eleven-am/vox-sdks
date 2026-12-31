defmodule ElevenVox.MixProject do
  use Mix.Project

  @version "0.1.1"
  @source_url "https://github.com/eleven-am/vox-sdks"
  @source_ref "elixir/vox/v#{@version}"

  def project do
    [
      app: :eleven_vox,
      version: @version,
      elixir: ">= 1.19.5 and < 2.0.0",
      start_permanent: Mix.env() == :prod,
      elixirc_paths: elixirc_paths(Mix.env()),
      deps: deps(),
      description: "Elixir gRPC SDK for Vox speech and realtime calls",
      package: package(),
      source_url: @source_url,
      docs: [
        main: "readme",
        extras: ["README.md"],
        source_ref: @source_ref,
        source_url_pattern: "#{@source_url}/blob/#{@source_ref}/elixir/vox/%{path}#L%{line}"
      ]
    ]
  end

  def application do
    [
      extra_applications: [:logger, :ssl]
    ]
  end

  defp deps do
    [
      {:grpc, "~> 1.1.0"},
      {:jason, "~> 1.4"},
      {:mint, "~> 1.12 and >= 1.12.2"},
      {:plug, "~> 1.21"},
      {:plug_crypto, "~> 2.2 and >= 2.2.1"},
      {:hpax, "~> 1.1 and >= 1.1.1"},
      {:protobuf, "~> 0.17.1"},
      {:websock_adapter, "~> 0.6"},
      {:ex_doc, "~> 0.38", only: :dev, runtime: false}
    ]
  end

  defp elixirc_paths(:test), do: ["lib", "test/support"]
  defp elixirc_paths(_env), do: ["lib"]

  defp package do
    [
      licenses: ["GPL-3.0-only"],
      links: %{"GitHub" => @source_url},
      files: ["LICENSE", "lib", "mix.exs", "README.md"]
    ]
  end
end
