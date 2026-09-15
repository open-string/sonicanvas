// SPDX-License-Identifier: MIT
using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace Sonicanvas;

public sealed class ModelException(string message) : Exception(message);

public static class J
{
    public static string? Text(this JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
    public static bool Flag(this JsonNode? n) => n.Boolean() ?? false;
    public static bool? Boolean(this JsonNode? n)
    {
        if (n is not JsonValue v) return null;
        if (v.TryGetValue<bool>(out var b)) return b;
        if (v.TryGetValue<double>(out var d)) return d != 0;
        if (v.TryGetValue<int>(out var i)) return i != 0;
        if (v.TryGetValue<long>(out var l)) return l != 0;
        return null;
    }
    public static double? Number(this JsonNode? n)
    {
        if (n is null) return null;
        if (n is JsonValue v)
        {
            if (v.TryGetValue<double>(out var d)) return double.IsFinite(d) ? d : null;
            if (v.TryGetValue<int>(out var i)) return i;
            if (v.TryGetValue<long>(out var l)) return l;
            if (v.TryGetValue<bool>(out var b)) return b ? 1 : 0;
            if (v.TryGetValue<string>(out var s))
            {
                if (string.IsNullOrWhiteSpace(s)) return null;
                if (double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out d) && double.IsFinite(d)) return d;
            }
        }
        return null;
    }
    public static int? Rounded(this JsonNode? n)
    {
        var d = n.Number();
        if (d is null || d < int.MinValue || d > int.MaxValue) return null;
        return (int)Math.Round(d.Value, MidpointRounding.AwayFromZero);
    }
    public static double Clamp(JsonNode? n, double fallback, double low, double high) => Math.Clamp(n.Number() ?? fallback, low, high);
    public static string? Coerced(this JsonNode? n) => n?.Text() ?? (n is JsonValue ? n.ToJsonString() : null);
    public static bool Truthy(this JsonNode? n) => n is not null && n.ToJsonString() is not "false" and not "0" and not "\"\"" and not "[]" and not "{}";
    public static JsonNode? Copy(this JsonNode? n) => n?.DeepClone();
    public static JsonObject Object(this JsonNode? n) => n as JsonObject ?? throw new ModelException("expected JSON object");
    public static JsonArray Array(this JsonNode? n) => n as JsonArray ?? throw new ModelException("expected JSON array");
    public static JsonObject Obj(params (string key, JsonNode? value)[] fields)
    {
        var o = new JsonObject();
        foreach (var (key, value) in fields) o[key] = value.Copy();
        return o;
    }
    public static string Id(string prefix) => prefix + "_" + Convert.ToHexString(RandomNumberGenerator.GetBytes(5)).ToLowerInvariant();
    public static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    public static string Required(JsonNode? n, string message) => n.Text() is { Length: > 0 } s ? s : throw new ModelException(message);
    public static JsonArray Items(IEnumerable<JsonNode?> items) => new(items.Select(Copy).ToArray());
}
