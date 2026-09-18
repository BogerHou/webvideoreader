import AppKit
let directory = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = size * scale
        let image = NSImage(size: NSSize(width: 1024, height: 1024))
        image.lockFocus()
        NSColor(calibratedRed: 0.10, green: 0.14, blue: 0.12, alpha: 1).setFill()
        NSBezierPath(roundedRect: NSRect(x: 36, y: 36, width: 952, height: 952), xRadius: 218, yRadius: 218).fill()
        NSColor(calibratedRed: 0.73, green: 0.85, blue: 0.68, alpha: 1).setFill()
        NSBezierPath(roundedRect: NSRect(x: 250, y: 204, width: 524, height: 616), xRadius: 68, yRadius: 68).fill()
        NSColor(calibratedRed: 0.16, green: 0.24, blue: 0.17, alpha: 1).setFill()
        for (y, width) in [(634, 324), (502, 324), (370, 218)] {
            NSBezierPath(roundedRect: NSRect(x: 350, y: y, width: width, height: 43), xRadius: 20, yRadius: 20).fill()
        }
        image.unlockFocus()
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        image.draw(in: NSRect(x: 0, y: 0, width: pixels, height: pixels))
        NSGraphicsContext.restoreGraphicsState()
        let name = "icon_\(size)x\(size)" + (scale == 2 ? "@2x" : "") + ".png"
        try rep.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent(name))
    }
}
