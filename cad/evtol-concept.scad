// eVTOL layout model. All dimensions are in millimetres.
// +X points aft, +Y points toward the cargo opening, +Z points up.

configuration = "fixed"; // [fixed, tilt_mockup]
view = "assembly"; // [assembly, tilt_module, cargo_module]
show_disks = true;
cargo_offset = 0; // 0 = docked, 370 = pulled clear for an exploded view
mockup_angle = -8; // Display pose of the aft, bladeless mockup

$fn = 48;
body_length = 1300;
body_width = 360;
body_height = 320;
body_floor = 110;
hub_spacing = 700;
front_hub_z = 510;
rear_hub_z = 670;
rotor_diameter = 1020;
box_outer = [560, 310, 230];
box_inner = [550, 300, 220];
box_bottom_z = 124;
rail_spacing = 410;

frame_color = "#24394E";
shell_color = "#7194AC";
rotor_color = "#135D74";
module_color = "#C87329";
box_color = "#DAA739";
metal_color = "#A1B8C7";

module block_at(position, size) {
    translate(position) cube(size, center = true);
}

module frame() {
    color(frame_color) {
        for (side = [-1, 1])
            block_at([0, side*162, body_floor + body_height - 20], [1130, 24, 24]);
        for (station = [-hub_spacing/2, hub_spacing/2]) {
            block_at([station, 0, 418], [128, 338, 24]);
            block_at([station, 0, 127], [100, 326, 34]);
        }
    }
    color(shell_color) {
        // Tapered end covers leave the central side opening accessible.
        for (end = [-1, 1])
            hull() {
                block_at([end*340, 0, 270], [1, body_width, body_height]);
                block_at([end*(body_length/2 - 1), 0, 256], [2, 186, 176]);
            }
        block_at([0, 0, 421], [680, body_width, 18]);
    }
    color("#527882") block_at([0, 0, 380], [276, 138, 44]); // Battery envelope
    color(frame_color) {
        for (side = [-1, 1]) {
            block_at([0, side*216, 14], [1060, 28, 28]);
            for (station = [-425, 425])
                hull() {
                    block_at([station, side*216, 20], [28, 26, 24]);
                    block_at([station, side*140, 118], [28, 26, 24]);
                }
        }
    }
}

module cargo_mount() {
    color(metal_color) {
        for (side = [-1, 1]) {
            block_at([side*rail_spacing/2, 0, box_bottom_z - 12], [22, 338, 12]);
            block_at([side*275, 0, box_bottom_z - 13], [145, 28, 10]);
        }
        for (side = [-1, 1])
            block_at([0, side*162, box_bottom_z - 19], [432, 14, 8]);
        block_at([0, -162, box_bottom_z + 2], [126, 14, 38]); // Inner stop
        block_at([0, 162, box_bottom_z - 11], [60, 14, 20]); // Latch receiver below the extraction path
    }
}

module cargo_box() {
    color(box_color)
        translate([0, 0, box_bottom_z])
            difference() {
                translate([0, 0, box_outer.z/2]) cube(box_outer, center = true);
                translate([0, 0, 5 + (box_inner.z+15)/2])
                    cube([box_inner.x, box_inner.y, box_inner.z+15], center = true);
            }
    color("#EDC56C") {
        block_at([0, 0, box_bottom_z + box_outer.z - 2.5], [560, 310, 5]);
        for (side = [-1, 1])
            block_at([side*rail_spacing/2, 0, box_bottom_z - 3], [18, 290, 6]);
    }
    color(frame_color) block_at([0, 154, box_bottom_z + 25], [42, 12, 14]); // Folded latch marker
}

module rotor_head(show_blades, show_envelope) {
    color(rotor_color) {
        translate([0, 0, -19]) cylinder(d = 14, h = 40, center = true);
        cylinder(d = 62, h = 22, center = true);
        if (show_blades) {
            block_at([0, 0, 0], [28, 108, 12]);
            for (side = [-1, 1])
                block_at([0, side*(rotor_diameter/4 + 25), 0], [46, rotor_diameter/2 - 50, 7]);
        }
    }
    if (show_envelope)
        color([0.26, 0.65, 0.76, 0.18]) cylinder(d = rotor_diameter, h = 0.8, center = true);
}

module pod(moving, show_blades, show_envelope) {
    color(moving ? module_color : shell_color)
        block_at([0, 0, -48], [152, 118, 62]); // Electric drive envelope; the tilt-hinge rotor head is represented schematically
    rotor_head(show_blades, show_envelope);
}

module fixed_station(station, hub_z, show_blades = true, show_envelope = true) {
    translate([station, 0, 0]) {
        color(frame_color) block_at([0, 0, 438], [146, 164, 16]);
        color(frame_color) hull() {
            block_at([0, 0, 445], [120, 128, 10]);
            block_at([0, 0, hub_z - 52], [85, 98, 10]);
        }
        translate([0, 0, hub_z]) pod(false, show_blades, show_envelope);
    }
}

module tilt_station(station, hub_z, angle) {
    pivot_z = hub_z - 48;
    translate([station, 0, 0]) {
        color(frame_color) block_at([0, 0, 438], [146, 164, 16]);
        color(frame_color)
            for (side = [-1, 1])
                hull() {
                    block_at([0, side*72, 448], [120, 20, 10]);
                    block_at([0, side*72, pivot_z], [75, 20, 76]);
                }
        color(metal_color)
            for (side = [-1, 1])
                translate([0, side*72, pivot_z]) rotate([90, 0, 0])
                    cylinder(d = 32, h = 42, center = true); // Coaxial side pivots
        translate([0, 0, pivot_z]) rotate([0, angle, 0]) {
            translate([0, 0, 48]) pod(true, false, false);
            color(module_color) block_at([71, 55, -25], [66, 20, 14]); // Actuator lever marker
        }
        color(metal_color) block_at([96, 75, (448+pivot_z)/2], [55, 32, 74]); // Actuator envelope
    }
}

module assembly() {
    frame();
    cargo_mount();
    translate([0, cargo_offset, 0]) cargo_box();
    fixed_station(-hub_spacing/2, front_hub_z, true, show_disks);
    if (configuration == "tilt_mockup")
        tilt_station(hub_spacing/2, rear_hub_z, mockup_angle);
    else
        fixed_station(hub_spacing/2, rear_hub_z, true, show_disks);
}

if (view == "tilt_module") {
    translate([0, 0, -430]) tilt_station(0, rear_hub_z, mockup_angle);
} else if (view == "cargo_module") {
    translate([0, 0, -box_bottom_z]) {
        cargo_mount();
        translate([0, cargo_offset, 0]) cargo_box();
    }
} else {
    assembly();
}
