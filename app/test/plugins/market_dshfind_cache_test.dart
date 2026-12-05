// The dshfind market's copy on the phone: kept six hours without asking,
// then revalidated with its ETag (304); a pull or 重试 always asks; offline
// uses the copy at any age; without a copy, failures fail. The first read
// in a session answers from the copy at any age, so the market list renders
// at once, and refreshes a stale copy in the background for the next read.

import 'dart:convert';

import 'package:dsh_app/state/plugins_state.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_plugin_host.dart';

class _Server {
  String body = jsonEncode(sampleIndex);
  bool down = false;

  /// Every GET: `<url>`, or `<url> <etag>` when one was sent.
  final requests = <String>[];

  String get tag => '"${body.hashCode}"';

  Future<MarketFile> get(Uri url, {String? etag}) async {
    requests.add(etag == null ? '$url' : '$url $etag');
    if (down) throw const MarketFetchException('offline');
    return (text: tag == etag ? null : body, etag: tag);
  }
}

/// Moves the copy's fetch time [age] into the past.
Future<void> _age(Duration age) async {
  final prefs = await SharedPreferences.getInstance();
  final copy = jsonDecode(prefs.getString('market.dshfind')!) as Map<String, Object?>;
  copy['at'] = DateTime.parse(copy['at']! as String).subtract(age).toIso8601String();
  await prefs.setString('market.dshfind', jsonEncode(copy));
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('answers for six hours without a request, then revalidates with its ETag', () async {
    final server = _Server();
    final first = await fetchDshfindMarket(get: server.get);
    expect(server.requests, [dshfindIndexUrl]);
    expect(first.entries, isNotEmpty);

    server.requests.clear();
    await _age(const Duration(hours: 5, minutes: 59));
    final again = await fetchDshfindMarket(get: server.get);
    expect(server.requests, isEmpty);
    expect(again.entries.map((e) => e.name), first.entries.map((e) => e.name));

    await _age(const Duration(hours: 6));
    final unchanged = await fetchDshfindMarket(get: server.get);
    expect(server.requests, ['$dshfindIndexUrl ${server.tag}']);
    expect(unchanged.entries.map((e) => e.name), first.entries.map((e) => e.name));
    // The 304 renewed it.
    server.requests.clear();
    await fetchDshfindMarket(get: server.get);
    expect(server.requests, isEmpty);
  });

  test('a pull always asks; offline uses the copy at any age; without a copy failures fail', () async {
    final server = _Server();
    await fetchDshfindMarket(get: server.get);
    server.requests.clear();
    await fetchDshfindMarket(get: server.get, refresh: true);
    expect(server.requests, hasLength(1));

    await _age(const Duration(days: 30));
    server.down = true;
    final offline = await fetchDshfindMarket(get: server.get);
    expect(offline.entries, isNotEmpty);

    SharedPreferences.setMockInitialValues({});
    await expectLater(fetchDshfindMarket(get: server.get), throwsA(isA<MarketFetchException>()));
  });

  test('the provider: the first read answers from a stale copy at once and refreshes it in the background', () async {
    final server = _Server();
    await fetchDshfindMarket(get: server.get);
    await _age(const Duration(days: 1));
    final oldTag = server.tag;
    final changed = jsonDecode(jsonEncode(sampleIndex)) as Map<String, Object?>;
    (changed['plugins']! as List).removeLast();
    server.body = jsonEncode(changed);
    server.requests.clear();

    final container = ProviderContainer(overrides: [marketFileFetcherProvider.overrideWithValue(server.get)]);
    addTearDown(container.dispose);
    final catalog = await container.read(marketCatalogProvider.future);
    // The stale copy answered: still the old entry count, no waiting.
    expect(catalog.entries, hasLength((sampleIndex['plugins']! as List).length));

    // The background refresh revalidates with the copy's ETag and lands
    // the new index in the copy.
    final prefs = await SharedPreferences.getInstance();
    var stored = '';
    for (var i = 0; i < 100 && stored != server.body; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 20));
      stored = (jsonDecode(prefs.getString('market.dshfind')!) as Map<String, Object?>)['index']! as String;
    }
    expect(server.requests, ['$dshfindIndexUrl $oldTag']);
    expect(stored, server.body);
  });
}
