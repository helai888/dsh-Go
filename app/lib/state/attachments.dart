import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:dsh_client/dsh_client.dart' show ImageAttachment;
import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/painting.dart'
    show FileImage, ImageConfiguration, ImageProvider, MemoryImage, ResizeImage, ResizeImagePolicy, imageCache;
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart';
import 'package:path_provider/path_provider.dart';

import '../l10n/l10n.dart';
import 'attachment_files_ohos.dart';
import 'connection_state.dart';

/// Something picked in the composer and not sent yet.
///
/// Images DSH takes inline (png, jpeg, webp, gif) ride in the prompt itself;
/// anything else is staged first (`fileUploads/upload`, or a streamed binary
/// upload on hosts that support it) and referenced by its receipt. Which one
/// is decided from the bytes, not the file name.
///
/// A picked file is copied into the app's staging directory and held by
/// [path] only: its bytes are never read into memory whole, and sending
/// streams them from disk. Small payloads assembled in memory (pasted or
/// shared text, media handed back by the engine) keep their [bytes] instead.
class DraftAttachment {
  DraftAttachment({required this.name, this.bytes, this.path, int? size, this.mediaType})
    : id = _nextId++,
      size = size ?? bytes?.length ?? 0;

  factory DraftAttachment.sniff(String name, Uint8List bytes) =>
      DraftAttachment(name: name, bytes: bytes, mediaType: inlineImageType(bytes));

  /// A picked file staged on disk at [path], of [size] bytes.
  factory DraftAttachment.staged({required String name, required String path, required int size, String? mediaType}) =>
      DraftAttachment(name: name, path: path, size: size, mediaType: mediaType);

  static int _nextId = 0;

  /// Stable within the app run; keys the tray and the optimistic bubble.
  final int id;
  final String name;

  /// Held bytes for in-memory payloads; null for staged files.
  final Uint8List? bytes;

  /// The staged file a picked attachment lives in; null for held bytes.
  /// Deleted when the draft drops the attachment ([discardDraftFiles]).
  final String? path;

  /// Set for inline images; null for files.
  final String? mediaType;

  final int size;

  bool get isImage => mediaType != null;
  bool get isStaged => path != null;

  /// The content in memory, read from the staged file when picked. Only
  /// call this for payloads bounded elsewhere (inline images, workspace
  /// publishing); sending a staged file streams it instead.
  Future<Uint8List> readBytes() => bytes != null ? Future<Uint8List>.value(bytes!) : File(path!).readAsBytes();

  /// The content as a stream: the staged file in chunks, or the held bytes
  /// as one chunk.
  Stream<List<int>> readStream() => path != null ? File(path!).openRead() : Stream<List<int>>.value(bytes!);
}

/// Valid file picks plus the first rejected item, so an unreadable or oversized
/// file does not discard the rest of a multi-selection.
class PickedAttachments {
  const PickedAttachments(this.attachments, {this.problem});

  final List<DraftAttachment> attachments;
  final String? problem;
}

/// DSH's inline image limit (`SessionProjections.imageLimits` default).
const maxImageBytes = 20 * 1024 * 1024;

/// The system share intake's per-file budget: the native side enforces it
/// before a share's files reach the composer at all (its Kotlin constants
/// match), and [ComposeRequest] keeps it as the share path's own budget.
/// The composer itself stages picked files on disk and streams them to the
/// engine, so it sets no byte limit for files.
const maxFileBytes = 200 * 1024 * 1024;

/// At most this many attachments per message (DSH allows 20 images).
const maxAttachments = 9;

/// The share intake's total budget, companion to [maxFileBytes]; the
/// composer no longer holds a message's files in memory, so it is not a
/// composer limit anymore.
const maxMessageBytes = 400 * 1024 * 1024;

/// What the OHOS native picker is told when no byte limit applies (its
/// channel numbers are doubles; this stays exact and unreachable in
/// practice).
const unboundedAttachmentBytes = 1 << 40;

/// Where picked files are staged until their message is sent. Tests point
/// it at a temporary directory.
Future<Directory> Function() attachmentStagingRoot = () async {
  final base = await getTemporaryDirectory();
  return Directory('${base.path}/dsh-attachments');
};

Future<Directory>? _stagingReady;

/// The staging directory, cleared of the previous run's leftovers on first
/// use: attachments never survive a restart (see DraftStore), so anything
/// already there is garbage from a run that ended mid-draft.
Future<Directory> stagingDirectory() => _stagingReady ??= () async {
  final dir = await attachmentStagingRoot();
  try {
    await for (final entity in dir.list()) {
      await entity.delete(recursive: true);
    }
  } on FileSystemException {
    // First run: the directory does not exist yet.
  }
  await dir.create(recursive: true);
  return dir;
}();

int _stageSerial = 0;

/// Copies [source] into the staging directory, sniffing the image type from
/// its first bytes. Returns the staged file, its size and its media type.
Future<({File file, int size, String? mediaType})> stageAttachmentStream(String name, Stream<List<int>> source) async {
  final dir = await stagingDirectory();
  final safe = name.replaceAll(RegExp(r'[/\\]'), '_');
  final file = File('${dir.path}/${DateTime.now().microsecondsSinceEpoch}-${_stageSerial++}-$safe');
  final sink = file.openWrite();
  final prefix = Uint8List(12);
  var prefixLength = 0;
  var size = 0;
  try {
    await for (final chunk in source) {
      final take = (prefix.length - prefixLength).clamp(0, chunk.length);
      if (take > 0) {
        prefix.setRange(prefixLength, prefixLength + take, chunk);
        prefixLength += take;
      }
      size += chunk.length;
      sink.add(chunk);
    }
    await sink.flush();
    await sink.close();
  } catch (_) {
    try {
      await sink.close();
    } catch (_) {
      // Already closed; the partial file goes away either way.
    }
    try {
      await file.delete();
    } catch (_) {
      // A later staging sweep removes what this could not.
    }
    rethrow;
  }
  return (
    file: file,
    size: size,
    mediaType: inlineImageType(Uint8List.sublistView(prefix, 0, prefixLength)),
  );
}

/// Stages a file already on disk (a photo pick, a share's cached copy).
Future<DraftAttachment> stageAttachmentFile(String name, File source) async {
  final staged = await stageAttachmentStream(name, source.openRead());
  return DraftAttachment.staged(name: name, path: staged.file.path, size: staged.size, mediaType: staged.mediaType);
}

/// Deletes the staged files of [attachments] (held bytes have none). A
/// file that is already gone is not an error: cleanup races are expected
/// when a draft is dropped in several places at once.
Future<void> discardDraftFiles(Iterable<DraftAttachment> attachments) async {
  for (final a in attachments) {
    final path = a.path;
    if (path == null) continue;
    try {
      await File(path).delete();
    } catch (_) {
      // Already deleted, or the staging sweep gets it next run.
    }
  }
}

/// A draft image's provider, decoded at [width] when given: staged files
/// decode from disk at that size instead of loading the whole image, held
/// bytes decode from memory.
ImageProvider draftImageProvider(DraftAttachment a, {int? width}) {
  final ImageProvider provider = a.path != null ? FileImage(File(a.path!)) : MemoryImage(a.bytes!);
  return width == null ? provider : ResizeImage(provider, width: width, policy: ResizeImagePolicy.fit);
}

/// Media type when [bytes] is an image DSH accepts inline, else null.
String? inlineImageType(Uint8List bytes) {
  bool at(int offset, List<int> sig) {
    if (bytes.length < offset + sig.length) return false;
    for (var i = 0; i < sig.length; i++) {
      if (bytes[offset + i] != sig[i]) return false;
    }
    return true;
  }

  if (at(0, const [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) {
    return 'image/png';
  }
  if (at(0, const [0xFF, 0xD8, 0xFF])) return 'image/jpeg';
  if (at(0, const [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (at(0, const [0x52, 0x49, 0x46, 0x46]) && at(8, const [0x57, 0x45, 0x42, 0x50])) {
    return 'image/webp';
  }
  return null;
}

/// "1.2 MB", "860 KB", "12 B".
String formatBytes(int bytes) {
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).round()} KB';
  final mb = bytes / (1024 * 1024);
  return '${mb < 10 ? mb.toStringAsFixed(1) : mb.round()} MB';
}

/// Why [a] can't be attached, or null when it can. Files have no byte
/// limit (they are staged on disk and streamed); images keep DSH's inline
/// limit.
String? attachmentProblem(DraftAttachment a) {
  if (a.size == 0) return appL10n.stateAttachmentEmpty(a.name);
  if (a.isImage && a.size > maxImageBytes) {
    return appL10n.stateAttachmentImageLimit(a.name);
  }
  return null;
}

/// Total size of [attachments], for carriers that still budget bytes.
int totalAttachmentBytes(Iterable<DraftAttachment> attachments) {
  var total = 0;
  for (final a in attachments) {
    total += a.size;
  }
  return total;
}

/// Why [a] can't join a message already holding [heldBytes], or null when it
/// fits. The composer sets no total (files are staged on disk, not held), so
/// only a caller that names a [limit] — a smaller carrier such as the web
/// page's composer, or the share intake's own budget — is refused.
String? attachmentBudgetProblem(int heldBytes, DraftAttachment a, {int? limit}) =>
    limit != null && heldBytes + a.size > limit ? appL10n.stateAttachmentTotalLimit : null;

/// The system pickers behind the composer's ＋ menu. Tests swap in a fake.
abstract class AttachmentPicker {
  Future<List<DraftAttachment>> pickImages({required int limit});
  Future<DraftAttachment?> takePhoto();

  /// [heldBytes] is what the tray already holds; kept for callers that track
  /// it, though picks are staged on disk and no longer refused for size.
  Future<PickedAttachments> pickFiles({int limit = maxAttachments, int heldBytes = 0});

  /// A small text file (an SSH private key); null when cancelled.
  Future<String?> pickTextFile({int maxBytes = 64 * 1024});
}

class DeviceAttachmentPicker implements AttachmentPicker {
  const DeviceAttachmentPicker();

  // Phone photos are 12–50 MP; the model gains nothing past ~2.5k on the long
  // side and the upload shrinks tenfold. Re-encoding also turns HEIC into JPEG.
  static const _maxSide = 2560.0;
  static const _quality = 88;

  @override
  Future<List<DraftAttachment>> pickImages({required int limit}) async {
    final picked = await ImagePicker().pickMultiImage(
      maxWidth: _maxSide,
      maxHeight: _maxSide,
      imageQuality: _quality,
      limit: limit,
      // No location/EXIF access needed: skips the media-location permission.
      requestFullMetadata: false,
    );
    return [for (final x in picked.take(limit)) await stageAttachmentFile(x.name, File(x.path))];
  }

  @override
  Future<DraftAttachment?> takePhoto() async {
    final x = await ImagePicker().pickImage(
      source: ImageSource.camera,
      maxWidth: _maxSide,
      maxHeight: _maxSide,
      imageQuality: _quality,
      requestFullMetadata: false,
    );
    if (x == null) return null;
    return stageAttachmentFile(x.name, File(x.path));
  }

  @override
  Future<PickedAttachments> pickFiles({int limit = maxAttachments, int heldBytes = 0}) async => _readAttachmentFiles(
    (await FilePicker.pickFiles()).map(_AttachmentFileInput.platform),
    limit: limit,
    heldBytes: heldBytes,
  );

  @override
  Future<String?> pickTextFile({int maxBytes = 64 * 1024}) async {
    final file = await FilePicker.pickFile();
    return file == null ? null : _readAttachmentText(_AttachmentFileInput.platform(file), maxBytes: maxBytes);
  }
}

// Both backends use the same bounded Dart reader. Android's FilePicker source
// and its metadata/stream behavior remain unchanged.
class _AttachmentFileInput {
  _AttachmentFileInput(this.name, this.lengthSync, this.readAsByteStream);
  _AttachmentFileInput.platform(PlatformFile file) : this(file.name, file.lengthSync, file.readAsByteStream);
  final String name;
  final int? Function() lengthSync;
  final Stream<Uint8List> Function() readAsByteStream;
}

/// Streams each pick into the staging directory. [heldBytes] no longer
/// gates anything (files are not held in memory); it stays in the picker
/// API for callers that still track it.
Future<PickedAttachments> _readAttachmentFiles(
  Iterable<_AttachmentFileInput> picked, {
  required int limit,
  required int heldBytes,
}) async {
  final accepted = <DraftAttachment>[];
  String? problem;
  for (final file in picked) {
    if (accepted.length >= limit) {
      problem ??= appL10n.chatAttachmentLimit(maxAttachments);
      break;
    }
    // Metadata cannot authorize a read (providers omit it or report stale
    // sizes); it only shortens the image check below once the true prefix
    // is known. The copy itself measures the real size.
    final length = file.lengthSync();
    final dir = await stagingDirectory();
    final safe = file.name.replaceAll(RegExp(r'[/\\]'), '_');
    final stagedFile = File('${dir.path}/${DateTime.now().microsecondsSinceEpoch}-${_stageSerial++}-$safe');
    final sink = stagedFile.openWrite();
    final prefix = Uint8List(12);
    var prefixLength = 0;
    var stagedSize = 0;
    String? mediaType;
    var imageTooLarge = false;
    var failed = false;
    try {
      await for (final chunk in file.readAsByteStream()) {
        // Signatures may span chunks. Inspect only the small prefix before
        // copying a chunk, and use image limits even with a misleading name.
        final take = (prefix.length - prefixLength).clamp(0, chunk.length);
        if (take > 0) {
          prefix.setRange(prefixLength, prefixLength + take, chunk);
          prefixLength += take;
        }
        mediaType = inlineImageType(Uint8List.sublistView(prefix, 0, prefixLength));
        if (mediaType != null &&
            ((length != null && length > maxImageBytes) || chunk.length > maxImageBytes - stagedSize)) {
          imageTooLarge = true;
          break; // Cancels the stream without copying the excess chunk.
        }
        stagedSize += chunk.length;
        sink.add(chunk);
      }
    } on Exception {
      failed = true;
    } finally {
      try {
        await sink.flush();
        await sink.close();
      } catch (_) {
        // A failed copy is reported below either way.
      }
    }
    final staged = DraftAttachment.staged(name: file.name, path: stagedFile.path, size: stagedSize, mediaType: mediaType);
    if (failed) {
      // A partial copy is not an attachment.
      problem ??= appL10n.stateShareReadFailed(file.name);
      await discardDraftFiles([staged]);
      continue;
    }
    if (imageTooLarge) {
      problem ??= appL10n.stateAttachmentImageLimit(file.name);
      await discardDraftFiles([staged]);
      continue;
    }
    final issue = attachmentProblem(staged);
    if (issue != null) {
      problem ??= issue;
      await discardDraftFiles([staged]);
    } else {
      accepted.add(staged);
    }
  }
  return PickedAttachments(accepted, problem: problem);
}

Future<String> _readAttachmentText(_AttachmentFileInput f, {required int maxBytes}) async {
  // Picker metadata can be absent or stale. It is only an early rejection;
  // enforce the byte budget on the stream before retaining each chunk.
  final length = f.lengthSync();
  if (length != null && length > maxBytes) {
    throw FormatException(appL10n.statePrivateKeyTooLarge);
  }
  final bytes = BytesBuilder();
  await for (final chunk in f.readAsByteStream()) {
    if (chunk.length > maxBytes - bytes.length) {
      // Leaving await-for cancels the source instead of reading the tail.
      throw FormatException(appL10n.statePrivateKeyTooLarge);
    }
    bytes.add(chunk);
  }
  return utf8.decode(bytes.takeBytes(), allowMalformed: true);
}

/// OH uses public ArkTS document grants and owned local cache files. Photos
/// keep the existing image-picker path; no URI is converted into a Dart path.
class OhosAttachmentPicker extends DeviceAttachmentPicker {
  const OhosAttachmentPicker();
  static const _files = OhosAttachmentFiles();

  @override
  Future<PickedAttachments> pickFiles({int limit = maxAttachments, int heldBytes = 0}) async {
    if (limit <= 0) return PickedAttachments(const [], problem: appL10n.chatAttachmentLimit(maxAttachments));
    return _files.consume(
      limit: limit.clamp(1, maxAttachments),
      maxFileBytes: unboundedAttachmentBytes,
      maxTotalBytes: unboundedAttachmentBytes,
      maxImageBytes: maxImageBytes,
      allowEmpty: false,
      use: (entries) async {
        final accepted = <DraftAttachment>[];
        String? problem;
        var used = heldBytes;
        for (final entry in entries) {
          if (accepted.length >= limit) {
            problem ??= appL10n.chatAttachmentLimit(maxAttachments);
            break;
          }
          if (entry.problem != null) {
            problem ??= _nativeAttachmentProblem(entry);
            continue;
          }
          final selected = await _readAttachmentFiles(
            [_AttachmentFileInput(entry.name, () => entry.size, entry.readAsByteStream)],
            limit: 1,
            heldBytes: used,
          );
          problem ??= selected.problem;
          accepted.addAll(selected.attachments);
          used += totalAttachmentBytes(selected.attachments);
        }
        return PickedAttachments(accepted, problem: problem);
      },
    );
  }

  @override
  Future<String?> pickTextFile({int maxBytes = 64 * 1024}) async => _files.consume(
    limit: 1,
    maxFileBytes: maxBytes,
    maxTotalBytes: maxBytes,
    maxImageBytes: 0,
    allowEmpty: true,
    use: (entries) async {
      if (entries.isEmpty) return null;
      final entry = entries.first;
      if (entry.problem == 'file_too_large' || entry.problem == 'total_too_large') {
        throw FormatException(appL10n.statePrivateKeyTooLarge);
      }
      if (entry.problem != null) {
        throw PlatformException(code: 'ohos_attachment_io', message: appL10n.chatOpenAttachmentFailed);
      }
      return _readAttachmentText(
        _AttachmentFileInput(entry.name, () => entry.size, entry.readAsByteStream),
        maxBytes: maxBytes,
      );
    },
  );
}

String _nativeAttachmentProblem(OhosAttachmentFile file) => switch (file.problem) {
  'file_too_large' => appL10n.stateAttachmentFileLimit(file.name),
  'image_too_large' => appL10n.stateAttachmentImageLimit(file.name),
  'total_too_large' => appL10n.stateAttachmentTotalLimit,
  'too_many' => appL10n.chatAttachmentLimit(maxAttachments),
  'empty' => appL10n.stateAttachmentEmpty(file.name),
  _ => appL10n.chatOpenAttachmentFailed,
};

AttachmentPicker createAttachmentPicker({String? operatingSystem}) =>
    (operatingSystem ?? (kIsWeb ? 'web' : Platform.operatingSystem)) == 'ohos'
    ? const OhosAttachmentPicker()
    : const DeviceAttachmentPicker();

final attachmentPickerProvider = Provider<AttachmentPicker>((ref) => createAttachmentPicker());

// Widths each sent image's thumbnail was decoded at. A refetch returns a new
// array and [MemoryImage] matches bytes by identity, so once these bytes are
// dropped their cache entries can never be hit again: evict them.
final _thumbnailWidths = Expando<Set<int>>();

MemoryImage sessionThumbnail(Uint8List bytes, int width) {
  (_thumbnailWidths[bytes] ??= {}).add(width);
  return MemoryImage(bytes);
}

void _evictSessionThumbnails(Uint8List bytes) {
  for (final width in _thumbnailWidths[bytes] ?? const <int>{}) {
    final image = ResizeImage(MemoryImage(bytes), width: width, policy: ResizeImagePolicy.fit);
    unawaited(image.obtainKey(ImageConfiguration.empty).then((key) => imageCache.evict(key, includeLive: false)));
  }
}

/// Bytes of an image a session's log refers to (`session/attachment`), for
/// thumbnails of sent messages. Dropped once no bubble shows it.
final sessionImageProvider = FutureProvider.autoDispose.family<Uint8List, (String, ImageAttachment)>((ref, key) async {
  final (sessionId, attachment) = key;
  final client = ref.watch(activeConnectionProvider.select((c) => c.value?.client));
  if (client == null) throw StateError(appL10n.commonNotConnected);
  // Scrolling a bubble out and back shouldn't refetch; let it go a bit later.
  final link = ref.keepAlive();
  Timer? release;
  ref.onCancel(() => release = Timer(const Duration(seconds: 30), link.close));
  ref.onResume(() => release?.cancel());
  ref.onDispose(() => release?.cancel());
  final bytes = (await client.attachment(sessionId, attachment)).bytes;
  if (ref.mounted) ref.onDispose(() => _evictSessionThumbnails(bytes));
  return bytes;
});
