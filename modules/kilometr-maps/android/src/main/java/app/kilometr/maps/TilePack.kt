package app.kilometr.maps

import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Czytnik archiwum kafelków KMTP (v1 raw / v2 gzip, patrz scripts/build-tile-pack.mjs).
 *
 * Katalog jest posortowany po (z, x, y), więc kafel szukamy wyszukiwaniem
 * binarnym wprost po pliku. Nie ładujemy indeksu do pamięci: pakiet ma
 * tysiące pozycji, a mapa pyta o nie wielokrotnie, ale pojedynczy odczyt
 * z pliku jest tańszy niż utrzymywanie struktury w RAM.
 *
 * Format:
 *   0..3   magic "KMTP"
 *   4..7   wersja (u32): 1 = nieskompresowany, 2 = gzip per-tile
 *   8..11  liczba kafelków (u32)
 *   12..15 maxzoom (u32)
 *   16..   katalog: offset u64, len u32, z u8, x u16, y u16, pad u8 (18 B na pozycję)
 *   potem  dane kafelków, kolejno wg katalogu
 */
class TilePack(val file: File) {

    companion object {
        private const val HEADER_BYTES = 32
        private const val ENTRY_BYTES = 18
        private const val MAX_TILE_BYTES = 10 * 1024 * 1024
    }

    class MissingTile : Exception("Brak kafla w pakiecie")

    private data class Header(val version: Int, val count: Int, val maxZoom: Int)

    private val raf: RandomAccessFile
    val version: Int
    val isGzipped: Boolean
    val count: Int
    val maxZoom: Int

    init {
        val handle = RandomAccessFile(file, "r")
        val header = try {
            val bytes = ByteBuffer.allocate(HEADER_BYTES).order(ByteOrder.LITTLE_ENDIAN)
            handle.seek(0)
            handle.readFully(bytes.array())
            // Magic to cztery bajty ASCII, więc porównujemy je jako tekst.
            val magic = String(bytes.array(), 0, 4, Charsets.US_ASCII)
            if (magic != "KMTP") throw IllegalStateException("To nie jest archiwum KMTP")
            bytes.position(4)
            val parsedVersion = bytes.int
            if (parsedVersion != 1 && parsedVersion != 2) {
                throw IllegalStateException("Nieobsługiwana wersja pakietu: $parsedVersion")
            }
            Header(parsedVersion, bytes.int, bytes.int)
        } catch (error: Throwable) {
            runCatching { handle.close() }
            throw error
        }
        raf = handle
        version = header.version
        isGzipped = (header.version == 2)
        count = header.count
        maxZoom = header.maxZoom
    }

    private data class Entry(val offset: Long, val length: Int, val z: Int, val x: Int, val y: Int)

    /** Kafel albo null, gdy pakiet go nie zawiera. */
    fun tile(z: Int, x: Int, y: Int): ByteArray? = synchronized(raf) {
        val e = find(z, x, y) ?: return null
        if (e.length <= 0 || e.length > MAX_TILE_BYTES) return null
        val buf = ByteArray(e.length)
        raf.seek(e.offset)
        raf.readFully(buf)
        buf
    }

    /**
     * Porównanie szukanego (z, x, y) z wpisem katalogu.
     * Wynik < 0 oznacza, że wpis jest mniejszy od szukanego, czyli szukamy
     * dalej w prawo. `find` używa tego kierunku przy wyszukiwaniu binarnym.
     */
    private fun compare(z: Int, x: Int, y: Int, e: Entry): Int {
        if (e.z != z) return e.z - z
        if (e.x != x) return e.x - x
        return e.y - y
    }

    private fun entryAt(i: Int): Entry {
        val b = ByteBuffer.allocate(ENTRY_BYTES).order(ByteOrder.LITTLE_ENDIAN)
        raf.seek(HEADER_BYTES.toLong() + i.toLong() * ENTRY_BYTES)
        raf.readFully(b.array())
        return Entry(
            b.long, // offset
            b.int, // length
            b.get().toInt(), // z
            b.short.toInt() and 0xFFFF, // x
            b.short.toInt() and 0xFFFF, // y
        )
    }

    private fun find(z: Int, x: Int, y: Int): Entry? {
        var lo = 0
        var hi = count - 1
        while (lo <= hi) {
            val mid = (lo + hi) / 2
            val e = entryAt(mid)
            val c = compare(z, x, y, e)
            when {
                c == 0 -> return e
                c < 0 -> lo = mid + 1   // wpis mniejszy, szukamy dalej w prawo
                else -> hi = mid - 1
            }
        }
        return null
    }

    fun close() = synchronized(raf) { raf.close() }
}
