//! 长截屏：多帧纵向拼接（手动多帧采集 + 自动重叠检测）。
//!
//! 对齐策略：把相邻两帧压成「行均值」一维曲线，在最大重叠范围内找均方误差最小的
//! 偏移量。全程只有一维曲线比对，4K 长图也能在毫秒级出结果，且对亮度渐变/纯色区域
//! 都足够稳健（与整图模板匹配相比，不要求像素级一致）。

use image::{GrayImage, RgbaImage};

/// 行均值签名：把一行像素压成一个亮度值，用于快速对齐相邻两帧。
fn row_means(img: &GrayImage) -> Vec<f32> {
    let width = img.width().max(1) as f64;
    (0..img.height())
        .map(|y| {
            let mut sum = 0f64;
            for x in 0..img.width() {
                sum += f64::from(img.get_pixel(x, y).0[0]);
            }
            (sum / width) as f32
        })
        .collect()
}

/// 求 `top` 底部与 `bottom` 顶部的最佳纵向重叠像素数（1..=max_overlap）。
///
/// 用行均值曲线的均方误差（MSE）衡量吻合度；MSE 最小者即最佳偏移。
pub fn find_vertical_overlap(top: &GrayImage, bottom: &GrayImage, max_overlap: u32) -> u32 {
    let top_h = top.height() as usize;
    let bottom_h = bottom.height() as usize;
    let max = (max_overlap as usize).min(top_h).min(bottom_h);
    if max == 0 {
        return 0;
    }
    let top_means = row_means(top);
    let bottom_means = row_means(bottom);

    let mut best = 0usize;
    let mut best_err = f64::INFINITY;
    for overlap in 1..=max {
        let mut err = 0f64;
        for i in 0..overlap {
            let a = f64::from(top_means[top_h - overlap + i]);
            let b = f64::from(bottom_means[i]);
            let d = a - b;
            err += d * d;
        }
        let mean_err = err / overlap as f64;
        if mean_err < best_err {
            best_err = mean_err;
            best = overlap;
        }
    }
    best as u32
}

/// 把两帧按重叠纵向拼接：`top` 全保留，`bottom` 从 `top` 底部向上裁掉 `overlap` 后接上。
fn stitch_pair(top: &RgbaImage, bottom: &RgbaImage, overlap: u32) -> RgbaImage {
    let width = top.width();
    let skip = overlap.min(top.height()).min(bottom.height());
    let out_h = top.height() + bottom.height() - skip;
    let mut out = RgbaImage::new(width, out_h);
    for y in 0..top.height() {
        for x in 0..width {
            out.put_pixel(x, y, *top.get_pixel(x, y));
        }
    }
    let start = top.height() - skip;
    for y in 0..bottom.height() {
        for x in 0..width {
            out.put_pixel(x, start + y, *bottom.get_pixel(x, y));
        }
    }
    out
}

/// 顺序拼接多帧。`overlap_override` 为 `Some` 时所有相邻对都用它；
/// 否则逐对自动检测重叠。要求所有帧宽度一致。
pub fn stitch_paths(
    frames: &[RgbaImage],
    overlap_override: Option<u32>,
    max_overlap: u32,
) -> Result<RgbaImage, String> {
    let Some(first) = frames.first() else {
        return Err("长截屏：没有可拼接的帧".to_string());
    };
    let width = first.width();
    if width == 0 {
        return Err("长截屏：帧宽为 0".to_string());
    }
    for (i, frame) in frames.iter().enumerate() {
        if frame.width() != width {
            return Err(format!(
                "长截屏：第 {} 帧宽 {} 与首帧宽 {} 不一致",
                i + 1,
                frame.width(),
                width
            ));
        }
    }

    let mut acc = first.clone();
    for i in 1..frames.len() {
        let next = &frames[i];
        let overlap = match overlap_override {
            Some(value) => value,
            None => {
                let top = image::DynamicImage::ImageRgba8(acc.clone()).to_luma8();
                let bottom = image::DynamicImage::ImageRgba8(next.clone()).to_luma8();
                find_vertical_overlap(&top, &bottom, max_overlap)
            }
        };
        acc = stitch_pair(&acc, next, overlap);
    }
    Ok(acc)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gray_with_rows(width: u32, height: u32, f: impl Fn(u32) -> u8) -> GrayImage {
        let mut img = GrayImage::new(width, height);
        for y in 0..height {
            let v = image::Luma([f(y)]);
            for x in 0..width {
                img.put_pixel(x, y, v);
            }
        }
        img
    }

    #[test]
    fn finds_exact_overlap() {
        // top: 底部 10 行是一条递增斜坡（5..95），前 10 行全 0
        let top = gray_with_rows(
            8,
            20,
            |y| if y < 10 { 0 } else { ((y - 10) * 10 + 5) as u8 },
        );
        // bottom: 顶部 10 行是同样的斜坡，后 10 行全 255
        let bottom = gray_with_rows(8, 20, |y| if y < 10 { (y * 10 + 5) as u8 } else { 255 });

        assert_eq!(find_vertical_overlap(&top, &bottom, 20), 10);
    }

    #[test]
    fn stitch_paths_with_override() {
        let a = RgbaImage::from_pixel(4, 10, image::Rgba([255, 0, 0, 255]));
        let b = RgbaImage::from_pixel(4, 8, image::Rgba([0, 0, 255, 255]));
        let out = stitch_paths(&[a, b], Some(3), 100).unwrap();
        assert_eq!(out.width(), 4);
        assert_eq!(out.height(), 10 + 8 - 3);
    }

    #[test]
    fn stitch_paths_rejects_width_mismatch() {
        let a = RgbaImage::new(4, 10);
        let b = RgbaImage::new(5, 10);
        assert!(stitch_paths(&[a, b], Some(0), 100).is_err());
    }
}
